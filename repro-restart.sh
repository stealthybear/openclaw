#!/usr/bin/env bash
# Live proof: the three-revision count restarts inside one turn, on a claude-cli gateway set up by
# repro.sh <label> setup. usage: repro-restart.sh <label>
# Needs Claude Code's native Agent tool (plugins.entries.anthropic.config.managedNativeTools).
# One message starts a native background helper, so its turn finishes an in-between answer, waits,
# then answers again when the helper reports. The probe revises every LOOP draft.
# Want: LOOP three times, a gap of 20+ s, LOOP three more times, and one agent_end after both.
set -u
L=$1; here=$(cd "$(dirname "$0")" && pwd); OC=${OCFIX:-$HOME/projects/openclaw-fixes/bin/ocfix}
"$OC" gw start "$L" >/dev/null; S=restart-$(date +%H%M%S); : >"$here/finalize-probe.log"
echo "== $L ($("$OC" gw ls | grep -w "$L" | head -1 | tr -s ' ')), session agent:main:$S"
out=$("$OC" gw ask "$L" "$S" 'Use the Agent tool once to start a general-purpose subagent in the background with the prompt: "Use the mcp__openclaw__exec tool to run: sleep 30. Then reply with just the word READY." After starting it, reply with just the word LOOP and nothing else. When the subagent reports back, again reply with just the word LOOP and nothing else.' --timeout 400 2>&1)
echo "$out"; echo "-- finalize-probe calls"; grep "$S" "$here/finalize-probe.log"
python3 - "$here/finalize-probe.log" "$S" "$out" <<'PY'
import json, sys
from datetime import datetime
c = [d for d in map(json.loads, open(sys.argv[1])) if (d.get("sessionKey") or "").endswith(sys.argv[2])]
f = [d for d in c if d["hook"] == "before_agent_finalize"]
at = lambda d: datetime.fromisoformat(d["at"].replace("Z", "+00:00"))
ends = [d for d in c if d["hook"] == "agent_end"]
gap = (at(f[3]) - at(f[2])).total_seconds() if len(f) > 3 else 0
ok = ([d["draft"] for d in f] == ["LOOP"] * 6 and [d["stopHookActive"] for d in f] == [False, True, True] * 2
      and gap >= 20 and len(ends) == 1 and at(ends[0]) > at(f[-1]) and "LOOP" in sys.argv[3])
print(("RESULT: PASS - " if ok else "RESULT: FAIL - ") + f"restart: drafts {[d['draft'][:20] for d in f]}, gap before 4th {gap:.0f}s, agent_end {len(ends)}")
PY
