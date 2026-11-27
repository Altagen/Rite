#!/usr/bin/env sh
# One unattended hour of the glyph probe on THIS desktop (the GPU path the VM lacks):
#
#   sh e2e/desktop-bench/hour.sh
#
# 1. wheel-replay, no fix            — does the GPU path show the stale paint, how often
# 2. wheel-replay, WEBKIT_DISABLE_COMPOSITING_MODE=1   (candidate A)
# 3. the default matrix with candidate A — what else the fix changes
#
# (Candidate B, the settings API's hardware-acceleration policy "never", left the window
# blank on the software GL path, reload or not: measured on the runner, dropped.)
#
# The session is kept awake and unlocked for the length of the run (systemd-inhibit), so
# the probe never waits behind a lock screen. The probe types and moves the pointer: the
# desktop must not be used meanwhile. Each step lands in out/hour/<step>, with its log.
#
#   RITE_REPLAY  the recorded stream (default: out/runs/base/claude-stream.txt)
#   RITE_HOUR_STEPS  which steps, e.g. "1 2" (default: 1 2 3)
set -u
REPO=$(cd "$(dirname "$0")/../.." && pwd)
cd "$REPO" || exit 1
OUT=$REPO/e2e/desktop-bench/out/hour
export RITE_REPLAY="${RITE_REPLAY:-$REPO/e2e/desktop-bench/out/runs/base/claude-stream.txt}"
[ -f "$RITE_REPLAY" ] || { echo "no replay stream: $RITE_REPLAY" >&2; exit 1; }
[ -x target/debug/rite ] || { echo "no target/debug/rite" >&2; exit 1; }
mkdir -p "$OUT"

if [ -z "${RITE_HOUR_INHIBITED:-}" ]; then
  exec env RITE_HOUR_INHIBITED=1 systemd-inhibit --what=idle:sleep:handle-lid-switch \
    --who=rite-probe --why="glyph probe run" --mode=block sh "$0" "$@"
fi
# KDE's locker follows its own idle timer as well: off for the run, restored after.
# An absent key is put back absent: writing back the empty value it reads as is not the same.
lock_was=$(kreadconfig6 --file kscreenlockerrc --group Daemon --key Autolock 2>/dev/null)
kwriteconfig6 --file kscreenlockerrc --group Daemon --key Autolock false
restore_lock() {
  if [ -n "$lock_was" ]; then
    kwriteconfig6 --file kscreenlockerrc --group Daemon --key Autolock "$lock_was"
  else
    kwriteconfig6 --file kscreenlockerrc --group Daemon --key Autolock --delete
  fi
}
trap restore_lock EXIT INT TERM

step() { # name timeout env... -- scenarios...
  name=$1 limit=$2; shift 2
  envs=""
  while [ "$1" != "--" ]; do envs="$envs $1"; shift; done; shift
  dir=$OUT/$name
  rm -rf "$dir"; mkdir -p "$dir"
  echo "[$(date +%T)] $name" | tee -a "$OUT/hour.log"
  # shellcheck disable=SC2086
  env RITE_PROBE_OUT="$dir" $envs timeout -s TERM "$limit" \
    python3 -I e2e/desktop-bench/host.py "$@" > "$dir/run.log" 2>&1
  rc=$?
  total=$(grep -cE '^  [A-Za-z0-9+()]+ +[a-z]+-' "$dir/run.log")
  flagged=$(grep -cE '^  [A-Z0-9+]*(LAYER|OVERLAY|GEOM)' "$dir/run.log")
  echo "[$(date +%T)] $name exit=$rc  $flagged/$total flagged" | tee -a "$OUT/hour.log"
}

for s in ${RITE_HOUR_STEPS:-1 2 3}; do
  case $s in
    1) step 1-replay-base 15m RITE_PROBE_SIZES=max,full RITE_WHEEL_REPS=8 -- wheel-replay ;;
    2) step 2-replay-A 15m RITE_PROBE_SIZES=max,full RITE_WHEEL_REPS=8 \
         RITE_PROBE_APPENV=WEBKIT_DISABLE_COMPOSITING_MODE=1 -- wheel-replay ;;
    3) step 3-matrix-A 30m RITE_PROBE_APPENV=WEBKIT_DISABLE_COMPOSITING_MODE=1 -- ;;
  esac
done
echo "evidence: $OUT"
