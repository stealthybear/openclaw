#!/usr/bin/env bash
set -euo pipefail

# Interleaved ABAB Android typing benchmark for openclaw/openclaw PR #229360.
# Usage:
#   BEFORE_APK=/path/to/before-debug.apk AFTER_APK=/path/to/after-debug.apk \
#     ./perf-chat-typing-abab.sh
#
# Both APKs are built with `./gradlew :app:assemblePlayDebug` after applying the
# identical fixture/instrumentation patch `perf-chat-typing-fixture.patch` to
# base `73a90464786cfb470b075469bc557a1b1a2ed82c` and head `9c597264f0944a2a8232cc3150cc548b6bdcddec`.

: "${BEFORE_APK:?set BEFORE_APK}"
: "${AFTER_APK:?set AFTER_APK}"
PKG="${PKG:-ai.openclaw.app.debug}"
TEXT="The quick brown fox jumps over the lazy dog while typing fast in a long chat"
WARMUP="${WARMUP:-1}"
SAMPLES="${SAMPLES:-5}"

run_one() {
  local apk=$1
  adb install -r -d -g "$apk" >/dev/null
  adb shell pm clear "$PKG" >/dev/null
  sleep 1
  adb shell am start -W -n "$PKG/ai.openclaw.app.MainActivity" \
    --ez openclaw.screenshotMode true \
    --es openclaw.screenshotScene chat >/dev/null
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null
  read -r X Y < <(adb shell cat /sdcard/ui.xml | python3 -c '
import re, sys, xml.etree.ElementTree as ET
root = ET.fromstring(sys.stdin.read())
boxes = [
    e.attrib["bounds"]
    for e in root.iter("node")
    if "Message Molty" in (e.attrib.get("text", "") + e.attrib.get("content-desc", ""))
]
x1, y1, x2, y2 = map(int, re.findall(r"\d+", boxes[0]))
print((x1 + x2) // 2, (y1 + y2) // 2)
')
  adb shell input swipe "$X" "$Y" "$X" "$Y" 60
  adb shell logcat -c
  adb shell dumpsys gfxinfo "$PKG" reset >/dev/null
  for ((i = 0; i < ${#TEXT}; i++)); do
    ch="${TEXT:i:1}"
    if [[ "$ch" == " " ]]; then
      adb shell input keyevent 62
    else
      adb shell input text "$ch"
    fi
    sleep 0.05
  done
  adb shell logcat -d -s ChatTypingBench:* | grep -E "ChatScreen\.compose|ChatComposer\.compose" | sort | uniq -c || true
  adb shell dumpsys gfxinfo "$PKG" | grep -E "Total frames|Janky frames|50th|90th|95th|99th"
  adb shell am force-stop "$PKG"
}

echo "Host: $(uname -r) | loadavg: $(cat /proc/loadavg)"
for ((w = 1; w <= WARMUP; w++)); do
  echo "=== warmup $w BEFORE ==="; run_one "$BEFORE_APK"
  echo "=== warmup $w AFTER  ==="; run_one "$AFTER_APK"
done
for ((s = 1; s <= SAMPLES; s++)); do
  echo "=== sample $s BEFORE ==="; run_one "$BEFORE_APK"
  echo "=== sample $s AFTER  ==="; run_one "$AFTER_APK"
done
echo "End loadavg: $(cat /proc/loadavg)"
