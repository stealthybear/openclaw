#!/usr/bin/env bash
# startup-lazy-warn2 live repro (ocfix repro contract). An explicitly enabled hook-only plugin file in
# plugins.load.paths starts with the Gateway while it has no manifest, and stops starting once an
# openclaw.plugin.json without activation sits beside it (documented). The bug: nothing says so.
# Phases, each a fresh Gateway start: A no manifest, B manifest without activation (the bug),
# C onStartup:true, D onStartup:false (intentional lazy: must stay quiet). E and F repeat B with the plugin
# selected in plugins.slots.memory: E without `kind` (the slot doesn't start it, so it must warn), F with
# kind "memory" (the slot starts it, so it must stay quiet). G: the plugin owns the context engine selected in
# plugins.slots.contextEngine, whose ID differs from the plugin's (the slot starts it: must stay quiet).
# H: listed only in plugins.allow, by a legacy ID the manifest declares; I: the same with onStartup:true. Neither
# starts: a legacy ID doesn't enable a plugin, so both must stay quiet. K and L: H and I with the current ID (K
# must report, L starts). J: activation holds only onCommands (must report).
# M: kind "memory" with plugins.slots.memory "none"; N: the same with onStartup:true. Neither starts (the slot is
# off, so onStartup can't help): both must stay quiet. O: plugin ID "minimax" in plugins.allow while
# plugins.deny has "minimax-portal", which the loader maps to "minimax"; P: the same with onStartup:true. Neither
# starts (denied): both must stay quiet. Q: P without the deny, the control that starts.
# R: activation holds only onCapabilities ["hook"], which starts the plugin: it must start, report and not fail
# `plugins doctor`. S: the manifest declares channel probe-chat and channels.probe-chat.enabled is false; T: the same
# with onStartup:true. Neither starts (the channel is off): both must stay quiet. U: S with the channel on, the
# control: the channel starts the plugin, so like R it starts and reports.
# Evidence per phase: the probe's gateway_start hook log line (only when the Gateway started it) and the
# lines `plugins inspect hook-probe`, `doctor --non-interactive` and `plugins doctor` print about it.
# The notice must not fail `plugins doctor`. A plugin enabled only in plugins.entries always exits 1 there, on
# main too ("can't verify where this plugin came from"). So its exit code is recorded twice: as enabled
# above, and with the plugin also in plugins.allow, which silences that other warning.
# `plugins doctor --json` is recorded in both states too, as ok/warnings/configurationWarnings: how often it lists
# the new warning (once when reported, never as a configuration warning), with ok matching the exit code.
# `doctor --lint --all --json` (opt-in checks) must hold the finding once in the same setups, with a fix hint about
# onStartup; its exit code is recorded, and so is that of the one check behind it (core/doctor/workspace-status).
# PASS = load states unchanged (A,C,F,G,L,Q,R,U start; the others don't), only B,E,J,K,R,U report it, in all three
# commands and in the JSON, and allowlisted `plugins doctor` exits 0 everywhere but F (memory-core's own warning)
# and H, I (stale legacy ID), as on main.
# A Gateway that never gets healthy is a FAIL.
# usage: repro.sh <label> setup | repro.sh <label>
set -uo pipefail
L=$1; MODE=${2:-run}
OC=${OCFIX:-$HOME/projects/openclaw-fixes/bin/ocfix}
here=$(cd "$(dirname "$0")" && pwd)
oc() { "$OC" gw oc "$L" -- "$@"; }
P=$HOME/.openclaw-ocfix-$L/hook-probe       # under the profile: the container gateway sees it
LOG=$P/hook-probe.log
mkdir -p "$P"
probe() { sed "s#@LOG@#$LOG#; s#@ID@#$1#" "$here/hook-probe.ts.in" >"$P/hook-probe.ts"; }
probe hook-probe  # every run: setup runs only on a new profile
if [ "$MODE" = setup ]; then
  oc config set plugins.load.paths "[\"$P/hook-probe.ts\"]" --strict-json >/dev/null
  oc config set plugins.entries.hook-probe.enabled true --strict-json >/dev/null
  exit 0
fi
WARN='activation|onStartup|load\.paths'
declare -A started inspectw doctorw doctorrc pdoctor pdentries pjson ejson lintn lintrc
json() {  # `plugins doctor --json` as ok/warnings/configurationWarnings
  oc plugins doctor --json 2>/dev/null | python3 -I -c '
import json, sys
s = sys.stdin.read()
try: d = json.loads(s[s.index("{"):])
except ValueError: sys.exit(print("unreadable"))
t = "has a manifest without activation.onStartup"
n = [x.get("code") for x in d["diagnostics"] if t in x["message"]]
print(str(d["ok"]).lower(), len(n), sum(t in w for w in d["configurationWarnings"]), sep="/", end=" %s\n" % ",".join(map(str, n)))'
}
lint() {  # `doctor --lint --json <check selection>`: our findings/those with our fix hint, then all findings
  oc doctor --lint --json "$@" 2>/dev/null | python3 -I -c '
import json, sys
s = sys.stdin.read()
try: d = json.loads(s[s.index("{"):])
except ValueError: sys.exit(print("unreadable"))
f = d["findings"]
n = [x.get("fixHint") or "" for x in f if x.get("requirement") == "implicit-startup-lost"]
print(len(n), sum(h.startswith("Set activation.onStartup") for h in n), sep="/", end=" of %d\n" % len(f))
for x in f: print("     ", x["severity"], x["checkId"], x.get("requirement") or "", file=sys.stderr)'
  return "${PIPESTATUS[0]}"
}
ALIAS=  # set: enable the plugin only through plugins.allow, by this ID
ID=hook-probe DENY=  # the plugin's ID; plugins.deny entry
CHANNEL=  # channels.probe-chat.enabled, for a manifest that declares that channel
phase() {  # phase <key> <title> <manifest json or empty> [slot value]: also set plugins.slots.<slot>
  [[ -z ${ONLY:-} || " $ONLY " == *" $1 "* ]] || return 0  # ONLY="M N": try a few phases; never a PASS
  echo; echo "=================== $1: $2"
  "$OC" gw stop "$L" >/dev/null 2>&1 || true
  oc config unset channels.probe-chat >/dev/null 2>&1 || true  # before the manifest that declares it goes
  rm -f "$P/openclaw.plugin.json" "$LOG"; probe "$ID"
  if [ -n "$3" ]; then printf '%s\n' "$3" >"$P/openclaw.plugin.json"; echo "manifest: $3"; else echo "manifest: none"; fi
  oc config unset plugins.allow >/dev/null 2>&1 || true  # left over from an interrupted run
  oc config unset plugins.deny >/dev/null 2>&1 || true
  oc config unset plugins.slots.memory >/dev/null 2>&1 || true
  oc config unset plugins.slots.contextEngine >/dev/null 2>&1 || true
  if [ -n "${4:-}" ]; then
    oc config set "plugins.slots.$4" "$5" >/dev/null 2>&1 || { echo "RESULT: FAIL - phase $1: could not set plugins.slots.$4"; exit 0; }
    echo "plugins.slots.$4: $(oc config get "plugins.slots.$4" 2>/dev/null | tail -1)"
  fi
  if [ -n "$CHANNEL" ]; then
    oc config set channels.probe-chat.enabled "$CHANNEL" --strict-json >/dev/null 2>&1 || { echo "RESULT: FAIL - phase $1: could not set channels.probe-chat"; exit 0; }
    echo "channels.probe-chat: $(oc config get channels.probe-chat --json 2>/dev/null | tr -d ' \n')"
  fi
  local allow=hook-probe
  if [ -n "$ALIAS" ]; then
    allow=$ALIAS
    oc config unset plugins.entries.hook-probe >/dev/null 2>&1 || true
    oc config set plugins.allow "[\"$ALIAS\"]" --strict-json >/dev/null 2>&1 || { echo "RESULT: FAIL - phase $1: could not set plugins.allow"; exit 0; }
    echo "plugins.allow: $ALIAS (no plugins.entries)"
    if [ -n "$DENY" ]; then
      oc config set plugins.deny "[\"$DENY\"]" --strict-json >/dev/null 2>&1 || { echo "RESULT: FAIL - phase $1: could not set plugins.deny"; exit 0; }
      echo "plugins.deny: $DENY"
    fi
  else
    oc config set plugins.entries.hook-probe.enabled true --strict-json >/dev/null 2>&1 || { echo "RESULT: FAIL - phase $1: could not enable the plugin"; exit 0; }
  fi
  "$OC" gw start "$L" >/dev/null 2>&1 || true
  local ready=no
  for _ in $(seq 40); do oc health --json >/dev/null 2>&1 && { ready=yes; break; }; sleep 3; done
  [ "$ready" = yes ] || { echo "RESULT: FAIL - phase $1: the Gateway never became healthy"; exit 0; }
  sleep 6  # gateway_start hooks run just after listening
  echo "-- probe log (gateway_start = the Gateway started it)"; cat "$LOG" 2>/dev/null || echo "(empty: not started)"
  grep -q gateway_start "$LOG" 2>/dev/null && started[$1]=yes || started[$1]=no
  echo "-- plugins inspect $ID: diagnostic lines"
  local ins; ins=$(oc plugins inspect "$ID" 2>&1 | grep -i -E "$WARN" | head -6); echo "${ins:-(none)}"
  [ -n "$ins" ] && inspectw[$1]=yes || inspectw[$1]=no
  echo "-- doctor --non-interactive: lines about it"
  local dout doc; dout=$(oc doctor --non-interactive 2>&1); doctorrc[$1]=$?; doc=$(grep -i -E "$ID.*($WARN)|($WARN).*$ID|onStartup" <<<"$dout" | head -6); echo "${doc:-(none)}"; echo "exit ${doctorrc[$1]}"
  [ -n "$doc" ] && doctorw[$1]=yes || doctorw[$1]=no
  local pd rc; oc plugins doctor >/dev/null 2>&1; pdentries[$1]=$?
  echo "-- plugins doctor, as enabled above: exit ${pdentries[$1]}"
  local j; j=$(json); ejson[$1]=${j%% *}; echo "   --json (ok/warnings/configurationWarnings, code): $j"
  oc config set plugins.allow "[\"$allow\"]" --strict-json >/dev/null 2>&1 || { echo "RESULT: FAIL - phase $1: could not set plugins.allow"; exit 0; }
  pd=$(oc plugins doctor 2>&1); rc=$?; j=$(json); pjson[$1]=${j%% *}
  echo "-- doctor --lint --all, with $allow in plugins.allow: our findings/with our fix hint, and its exit code"
  lintn[$1]=$(lint --all 2>/dev/null); lintrc[$1]=$?; echo "${lintn[$1]}, exit ${lintrc[$1]}"
  echo "   only core/doctor/workspace-status:"
  local one onerc; one=$(lint --only core/doctor/workspace-status 2>&1); onerc=$?; echo "$one"; echo "   exit $onerc"; lintrc[$1]+=/$onerc
  oc config unset plugins.allow >/dev/null 2>&1 || true
  echo "-- plugins doctor, with $allow in plugins.allow: lines about it, and its exit code"
  local pl; pl=$(grep -i -E "$WARN" <<<"$pd" | head -6); echo "${pl:-(none)}"; echo "exit $rc"; echo "   --json (ok/warnings/configurationWarnings, code): $j"
  [ "$rc" != 0 ] && [ -z "$pl" ] && { echo "-- what else plugins doctor says (first lines)"; grep -v '^[[:space:]]*$' <<<"$pd" | head -8; }
  [ -n "$pl" ] && pdoctor[$1]=yes/$rc || pdoctor[$1]=no/$rc
}
M='"id":"hook-probe","configSchema":{"type":"object","additionalProperties":false}'
phase A "no manifest" ""
phase B "manifest, no activation (bug)" "{$M}"
phase C "manifest, onStartup true" "{$M,\"activation\":{\"onStartup\":true}}"
phase D "manifest, onStartup false" "{$M,\"activation\":{\"onStartup\":false}}"
phase E "memory slot, manifest without kind or activation" "{$M}" memory hook-probe
phase F "memory slot, manifest with kind memory, no activation" "{$M,\"kind\":\"memory\"}" memory hook-probe
phase G "owner of the selected context engine, no activation" "{$M,\"kind\":\"context-engine\",\"contextEngineIds\":[\"probe-engine\"]}" contextEngine probe-engine
ALIAS=old-hook-probe
phase H "allowed by a legacy ID, no activation" "{$M,\"legacyPluginIds\":[\"old-hook-probe\"]}"
phase I "allowed by a legacy ID, onStartup true" "{$M,\"legacyPluginIds\":[\"old-hook-probe\"],\"activation\":{\"onStartup\":true}}"
ALIAS=hook-probe
phase K "allowed by its current ID, no activation" "{$M}"
phase L "allowed by its current ID, onStartup true" "{$M,\"activation\":{\"onStartup\":true}}"
ALIAS=
phase R "activation holds only onCapabilities hook" "{$M,\"activation\":{\"onCapabilities\":[\"hook\"]}}"
C='"channels":["probe-chat"],"channelConfigs":{"probe-chat":{"schema":{"type":"object","properties":{"enabled":{"type":"boolean"}}}}}'
CHANNEL=false
phase S "its channel is switched off, no activation" "{$M,$C}"
phase T "its channel is switched off, onStartup true" "{$M,$C,\"activation\":{\"onStartup\":true}}"
CHANNEL=true
phase U "its channel is on, no activation" "{$M,$C}"
CHANNEL=
phase J "activation holds only onCommands" "{$M,\"activation\":{\"onCommands\":[\"policy-check\"]}}"
phase M "kind memory, memory slot off, no activation" "{$M,\"kind\":\"memory\"}" memory none
phase N "kind memory, memory slot off, onStartup true" "{$M,\"kind\":\"memory\",\"activation\":{\"onStartup\":true}}" memory none
ID=minimax ALIAS=minimax DENY=minimax-portal M=${M/hook-probe/minimax}
phase O "allowed, denied by a built-in alias, no activation" "{$M}"
phase P "allowed, denied by a built-in alias, onStartup true" "{$M,\"activation\":{\"onStartup\":true}}"
DENY=
phase Q "allowed under the same ID, not denied, onStartup true" "{$M,\"activation\":{\"onStartup\":true}}"
oc config unset plugins.allow >/dev/null 2>&1 || true
oc config unset channels.probe-chat >/dev/null 2>&1 || true
probe hook-probe
echo; echo "phase  started  inspect  doctor  plugins-doctor,allowlisted(reported/exit)  plugins-doctor,as-enabled(exit)  json,allowlisted  json,as-enabled  doctor(exit)  lint --all(ours/hint of all)  lint --all/workspace-status only(exit)"
bad=""
row() {  # row <key> <started> <reported> <allowlisted exit>
  [ -n "${started[$1]:-}" ] || { bad="$bad; $1: not run"; return; }
  local n=0 a=false e=false; [ "$3" = yes ] && n=1; [ "$4" = 0 ] && a=true; [ "${pdentries[$1]}" = 0 ] && e=true
  local got="${started[$1]} ${inspectw[$1]} ${doctorw[$1]} ${pdoctor[$1]} ${pjson[$1]} ${ejson[$1]} ${lintn[$1]%% *}" want="$2 $3 $3 $3/$4 $a/$n/0 $e/$n/0 $n/$n"
  echo "$1      ${started[$1]} ${inspectw[$1]} ${doctorw[$1]} ${pdoctor[$1]}   ${pdentries[$1]}   ${pjson[$1]} ${ejson[$1]}   ${doctorrc[$1]}   ${lintn[$1]}   ${lintrc[$1]}"
  [ "$got" = "$want" ] || bad="$bad; $1: $got (want $want)"
}
row A yes no 0; row B no yes 0; row C yes no 0; row D no no 0; row E no yes 0
row F yes no 1; row G yes no 0; row H no no 1; row I no no 1; row J no yes 0; row K no yes 0; row L yes no 0
row M no no 0; row N no no 0; row O no no 0; row P no no 0; row Q yes no 0
row R yes yes 0; row S no no 0; row T no no 0; row U yes yes 0
if [ -n "$bad" ]; then
  echo "RESULT: FAIL - started, inspect, doctor, plugins doctor/exit, its JSON allowlisted and as enabled, lint$bad"
else
  echo "RESULT: PASS - in these twenty-one setups, only enabled plugins whose manifest sets no onStartup are reported, kept out of startup (B, E, J, K) or started by another trigger (R, U), in all three commands and once in the JSON and in doctor --lint --all, without failing plugins doctor; a legacy ID alone does not enable a plugin (H, I), and a switched-off memory slot (M, N), a denied alias (O, P) and a switched-off channel (S, T) each keep onStartup from starting one"
fi
