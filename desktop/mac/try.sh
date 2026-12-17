#!/bin/bash
# Tries the built app on one of GitHub's throwaway Macs, as near to a person's use as a machine without a person gets.
# NEVER run this on your own Mac: it hands out recording permissions by writing them straight into the system's list.
#   mac/try.sh "<path to Rec to Repurpose.app>"
set -uo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "only for GitHub's machines"; exit 1; }
APP="$1"; HERE="$(cd "$(dirname "$0")/.." && pwd)"; T="$RUNNER_TEMP/try"; mkdir -p "$T"; BAD=0
sw_vers; uname -m

echo "== a microphone and a speaker, as a program (the machine has neither)"
brew install --cask blackhole-2ch >/dev/null 2>&1; sudo killall coreaudiod; sleep 4
system_profiler SPAudioDataType | grep -iE "blackhole|default" || echo "no BlackHole"

echo "== permissions"
for db in "/Library/Application Support/com.apple.TCC/TCC.db" "$HOME/Library/Application Support/com.apple.TCC/TCC.db"; do
  for who in com.contentforcoach.rec-to-repurpose com.google.Chrome; do
    for what in kTCCServiceScreenCapture kTCCServiceMicrophone kTCCServiceCamera kTCCServiceAudioCapture; do
      sudo sqlite3 "$db" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,indirect_object_identifier,flags) VALUES ('$what','$who',0,2,4,1,'UNUSED',0);" || echo "not written: $what for $who"
    done
  done
done
sudo killall tccd; sleep 2

echo "== who is recording: nobody, then ffmpeg"
H="$APP/Contents/Resources/app.asar.unpacked/mac/bin/call-users"
(sleep 12) | "$H" mic > "$T/mic.txt" 2>&1 &
sleep 3; "$APP/Contents/Resources/ffmpeg" -hide_banner -loglevel error -f avfoundation -i ":BlackHole 2ch" -t 4 -f null - 2>&1 | tail -3
wait; cat "$T/mic.txt"; grep -q ffmpeg "$T/mic.txt" || { echo "NOT SEEN: ffmpeg's microphone"; BAD=1; }
(sleep 2) | "$H" cam

show() { grep -v "cameras:" "$1/settings/log.txt" | cut -c1-600; find "$1/calls" -type f | while read -r f; do ls -la "$f" | awk '{print $5}' | tr '\n' ' '; basename "$f"; done; }
echo "== the app's own check, 10 seconds"
open -n -W "$APP" --args --selftest --data "$T/self" & O=$!
for i in $(seq 90); do kill -0 $O 2>/dev/null || break; sleep 1; done
show "$T/self"
grep -q '"stage":"done"' "$T/self/settings/log.txt" || { echo "FAILED: the app's own check"; BAD=1; screencapture -x "$T/screen.png"; pkill -f "Rec to Repurpose"; }

echo "== a pretend call in Chrome: noticed, recorded and stopped by itself?"
mkdir -p "$T/call/settings"; echo '{"setupDone":true}' > "$T/call/settings/settings.json"
# Signed out it records nothing. With a key of one's own no account is needed; this one is made up and never has to work.
echo 'GEMINI_API_KEY=pretend' > "$T/call/settings/.env"
open -n "$APP" --args --hidden --data "$T/call"; sleep 8
(cd "$HERE" && node test/staged-call.js --mic 1-36 --cam "")
for i in $(seq 100); do grep -qE '"stage": "(transcribe|upload)"' "$T"/call/calls/*/call.json 2>/dev/null && break; sleep 1; done
show "$T/call"; cat "$T"/call/calls/*/call.json
grep -qE '"stage": "(transcribe|upload)"' "$T"/call/calls/*/call.json || { echo "FAILED: the pretend call"; BAD=1; screencapture -x "$T/screen2.png"; }
pkill -f "Rec to Repurpose"
for f in "$T"/*/calls/*/*.mp4; do echo "$(basename "$f"): $("$APP/Contents/Resources/ffmpeg" -hide_banner -i "$f" 2>&1 | grep -E "Duration|Video:" | tr -s ' ' | cut -c1-110 | tr '\n' ' ')"; done
exit $BAD
