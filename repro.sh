#!/usr/bin/env bash
# #111631 live repro: a parent chat spawns a subagent that must read a file and run a command.
# Legs (arg 2): agy (default) = plain Antigravity chat (acp-antigravity, remembered native consent,
# no tools key); agy-deny = the same with tools.deny ["exec"]; claude = Claude CLI parent
# (claude-cli runtime, tools.profile "coding"; works on main since its coding tools are mediated);
# claude-deny = that with tools.deny ["exec"].
# Bug: the child's stored inheritedToolAllow has no ls/read/write/edit/exec (an uncontained
# Antigravity parent uses agy's own file and command tools, which the Gateway loopback leaves out,
# and its finite grant caps the child), so the child can't touch files or run commands.
# PASS = the child's stored list has the coding tools the parent really holds (deny legs: read but
# no exec) and, with CHILD_REPLY=1, the child returns the markers (deny legs: read marker only).
# A contained Antigravity child calls OpenClaw tools only with #218262, so CHILD_REPLY=1 for agy
# legs needs a build that has it.
# Needs a --pkg gateway: ocfix repro <name> --build --label <gw> [-- <leg>]
# usage: repro.sh <label> setup <pack dir>   (acpx plugin + Antigravity config; once, by hand)
#        repro.sh <label> [agy|agy-deny|claude|claude-deny]
set -u -o pipefail
L=$1 LEG=${2:-agy}
OC=${OCFIX:-$HOME/projects/openclaw-fixes/bin/ocfix}
H=$HOME/.openclaw-ocfix-$L
if [ "$LEG" = setup ]; then
  P=$(realpath "${3:?pack dir}")
  "$OC" gw oc "$L" -- plugins install "$(ls "$P"/openclaw-acpx-*.tgz)" --force --accept-capabilities | tail -1
  python3 -I - "$H/openclaw.json" <<'PY'
import json, sys
f = sys.argv[1]; c = json.load(open(f))
c.setdefault("plugins", {}).setdefault("entries", {}).setdefault("acpx", {})["enabled"] = True
c.setdefault("agents", {}).setdefault("entries", {}).setdefault("main", {})["nativeRuntimeConsent"] = ["acp-antigravity"]
json.dump(c, open(f, "w"), indent=2)
PY
  exit 0
fi
python3 -I - "$H/openclaw.json" "$LEG" <<'PY'
import json, sys
f, leg = sys.argv[1], sys.argv[2]
c = json.load(open(f)); c.pop("tools", None); t = {}
if leg.startswith("claude"): t["profile"] = "coding"
if leg.endswith("-deny"): t["deny"] = ["exec"]
if t: c["tools"] = t
d = c.setdefault("agents", {}).setdefault("defaults", {})
d["model"] = {"primary": "anthropic/claude-haiku-5-5" if leg.startswith("claude") else "acp-antigravity/gemini-4-hydrogen"}
json.dump(c, open(f, "w"), indent=2)
PY
"$OC" gw start "$L" | tail -1 || exit 1
T=$(date +%H%M%S)
R=$H/workspace/sina-read-$T.txt C=$H/workspace/sina-cmd-$T.txt
echo "READ-$T-OK" > "$R"; echo "CMD-$T-OK" > "$C"
echo "== leg $LEG: tools=$(jq -c '.tools // {}' "$H/openclaw.json") model=$(jq -c '.agents.defaults.model.primary' "$H/openclaw.json") build=$("$OC" gw ls 2>/dev/null | awk -v g="$L" '$1==g{print $NF}')"
TASK="Two steps, then reply. 1) Read the file $R with a file-reading tool. 2) Run the shell command: cat $C. Reply on two lines: READ: <exact file content, or the exact error> and CMD: <exact command output, or the exact error>. Do not use one step to do the other."
"$OC" gw ask "$L" "parent-$T" "Use the sessions_spawn tool to start a subagent with exactly this task: \"$TASK\" Do not read the files or run commands yourself. Wait for the subagent's result, then reply with: SUBAGENT SAID: <its reply verbatim>." --timeout 600 2>&1 | tail -6
for _ in $(seq 60); do
  "$OC" gw log "$L" --grep "subagent.*(complet|settled|ended)|announce" 2>/dev/null | grep -q . && break; sleep 5
done
sleep 20
"$OC" gw stop "$L" >/dev/null 2>&1
D=$(mktemp -d); cp "$H/agents/main/agent/openclaw-agent.sqlite" "$D/a.sqlite"
python3 -I - "$D/a.sqlite" "agent:main:parent-$T" "$LEG" "$T" "${CHILD_REPLY:-0}" <<'PY'
import json, sqlite3, sys
db, parent, leg, t, need_reply = sys.argv[1:6]
c = sqlite3.connect(db)
kids = []
for key, sid, j in c.execute("select session_key, current_session_id, entry_json from session_nodes"):
    e = json.loads(j)
    if e.get("spawnedBy") == parent: kids.append((key, sid, e))
coding = ["ls", "read", "write", "edit", "apply_patch", "exec", "process"]
if not kids:
    print("RESULT: FAIL - no spawned child found"); sys.exit()
key, sid, e = kids[-1]
allow = e.get("inheritedToolAllow")
has = lambda n: allow is None or n in allow
print(f"child {key}: stored list {'none (uncapped)' if allow is None else f'{len(allow)} tools'}; coding tools in it: {[n for n in coding if has(n)]}; deny: {e.get('inheritedToolDeny')}")
texts = []
for (ej,) in c.execute("select event_json from transcript_events where session_id=? and message_role='assistant' order by seq", (sid,)):
    m = (json.loads(ej or "{}").get("message") or {}).get("content") or []
    texts += [b.get("text", "") for b in m if isinstance(b, dict) and b.get("type") == "text"]
reply = (texts[-1] if texts else "").strip()
print("child final reply: " + (reply[:400] or "(none)"))
got_r, got_c = f"READ-{t}-OK" in reply, f"CMD-{t}-OK" in reply
deny = leg.endswith("-deny")
list_ok = all(has(n) for n in ["read", "write", "edit"]) and has("exec") != deny
reply_ok = got_r and got_c != deny
ok = list_ok and (reply_ok or need_reply != "1")
why = f"list {'ok' if list_ok else 'WRONG'} (read={has('read')} exec={has('exec')}); child reply read={got_r} cmd={got_c}" + ("" if need_reply == "1" else " (reply not required)")
print(("RESULT: PASS - " if ok else "RESULT: FAIL - ") + why)
PY
rm -rf "$D"
