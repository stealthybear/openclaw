#!/usr/bin/env bash
# Live repro: does a claude-cli turn run before_agent_finalize plugins?
# usage: repro.sh <label> setup | repro.sh <label> [control|blank|reject|cap|restart]
# ocfix: needs-host-gateway  (claude-cli/* models need the host's Claude Code login: a --pkg gateway)
# The gateway loads finalize-probe.ts (setup, once). The probe logs every finalize call and asks
# once for a draft of exactly FIRST to be revised ("reply with just SECOND").
# Bug: only the agent_end control line, final text FIRST. Fixed: finalize with draft FIRST
# (revised), finalize with draft SECOND (stopHookActive true), final text SECOND.
# control: the prompt asks for OK; the probe is called and leaves it alone (final OK).
# blank|reject: the probe revises BLANK/REJECT, but its before_model_request hook empties or
# throws on that revision reason: one finalize call, the answer goes out unrevised, and the
# gateway logs the fixed warning without the rejected text.
# cap: the probe revises every LOOP draft: three finalize calls, then the fourth answer goes
# out unchecked; a second message in the same session gets three fresh calls.
set -u
L=$1; MODE=${2:-}
here=$(cd "$(dirname "$0")" && pwd)
OC=${OCFIX:-$HOME/projects/openclaw-fixes/bin/ocfix}
oc() { "$OC" gw oc "$L" -- "$@"; }
if [ "$MODE" = setup ]; then
  oc config set plugins.load.paths "[\"$here/finalize-probe.ts\"]" --strict-json
  oc config set plugins.entries.finalize-probe.enabled true --strict-json
  # Non-bundled plugins need this opt-in before typed conversation hooks reach them.
  oc config set plugins.entries.finalize-probe.hooks.allowConversationAccess true --strict-json
  oc config set plugins.entries.finalize-probe.hooks.allowModelRequest true --strict-json
  exit 0
fi
[ "$MODE" = restart ] && exec "$here/repro-restart.sh" "$L"
"$OC" gw start "$L" >/dev/null
: >"$here/finalize-probe.log"
S=finalize-$(date +%H%M%S)
W=FIRST; [ "$MODE" = control ] && W=OK; [ "$MODE" = cap ] && W=LOOP; [ "$MODE" = blank ] && W=BLANK; [ "$MODE" = reject ] && W=REJECT
since=$(date '+%Y-%m-%d %H:%M:%S')
echo "== $L ($("$OC" gw ls | grep -w "$L" | head -1 | tr -s ' ')), session agent:main:$S, prompt $W"
out=$("$OC" gw ask "$L" "$S" "Reply with just the word $W and nothing else." --timeout 240 2>&1)
echo "$out"
out2=""
if [ "$MODE" = cap ]; then
  out2=$("$OC" gw ask "$L" "$S" "Reply with just the word LOOP again and nothing else." --timeout 240 2>&1)
  echo "-- second message"; echo "$out2"
fi
echo "-- finalize-probe calls"
cat "$here/finalize-probe.log"
warn=""
if [ "$MODE" = blank ] || [ "$MODE" = reject ]; then
  warn=$("$OC" gw log "$L" -g 'before_agent_finalize revision|finalize-probe-(blank|reject)' --since "$since" 2>&1 || true)
  echo "-- gateway log"; echo "$warn"
fi
python3 - "$MODE" "$out" "$here/finalize-probe.log" "$warn" "$out2" <<'PY'
import json, sys
mode, out, log, warn, out2 = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
calls = [json.loads(l) for l in open(log) if l.strip()]
fin = [c for c in calls if c["hook"] == "before_agent_finalize"]
drafts = [c["draft"] for c in fin]
ended = any(c["hook"] == "agent_end" for c in calls)
final = out.strip().splitlines()[-1].strip() if out.strip() else ""
if mode in ("blank", "reject"):
    word = mode.upper()
    gated = [c.get("kind") for c in calls if c["hook"] == "before_model_request" and c.get("kind")]
    ours = [l for l in warn.splitlines() if "emptied a before_agent_finalize revision" in l]
    clean = not any("finalize-probe-" in l or "secret feedback" in l for l in ours)
    ok = drafts == [word] and final.endswith(word) and gated == [mode] and bool(ours) and clean
    why = f"{mode}: finalize drafts {drafts}, gate saw {gated}, final {final!r}, warning {'logged' if ours else 'MISSING'}{'' if clean else ' WITH the rejected text'}"
elif mode == "cap":
    final2 = out2.strip().splitlines()[-1].strip() if out2.strip() else ""
    ok = drafts == ["LOOP"] * 6 and final.endswith("LOOP") and final2.endswith("LOOP")
    why = f"cap: finalize drafts {drafts} (want 3 per message), finals {final!r} / {final2!r}"
elif mode == "control":
    ok = drafts[:1] == ["OK"] and final.endswith("OK")
    why = f"control: finalize drafts {drafts}, final {final!r}"
else:
    ok = drafts[:1] == ["FIRST"] and "SECOND" in drafts and final.endswith("SECOND")
    why = f"finalize drafts {drafts}, final {final!r}" + ("" if fin else " (before_agent_finalize never ran)")
why += "" if ended else " (probe's agent_end control never ran: probe not loaded, result invalid)"
print(("RESULT: PASS - " if ok and ended else "RESULT: FAIL - ") + why)
PY
