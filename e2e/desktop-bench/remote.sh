#!/usr/bin/env sh
# The glyph probe (host.py) on a remote runner: a machine with its own Plasma Wayland
# session, so a run neither moves this desktop's windows nor types into them.
#
#   RITE_RUNNER=user@host sh e2e/desktop-bench/remote.sh [scenario ...]
#
#   RITE_RUNNER       ssh destination; required — no runner is assumed
#   RITE_RUNNER_KEY   key for it (default ~/.ssh/rite_runner), used alone (IdentitiesOnly)
#   RITE_RUNNER_LIMIT ceiling for the whole run on the runner (timeout(1) syntax; default
#                     3h, or the soak's length plus 30 minutes)
#   RITE_SOAK_MINUTES, RITE_SOAK_SEED   the soak scenario's length (default 60) and seed
#   RITE_REPLAY_FILE  a terminal stream (wheel-claude's claude-stream.txt) for wheel-replay
#
# The runner needs: a logged-in Plasma Wayland session for the ssh user (autologin), its
# screen locker off, spectacle, qdbus6, ImageMagick 7, python3, fish, WebKitGTK 4.1, and
# /dev/uinput writable by the user for real keys. Nothing is installed from here.
#
# Shipped each run: the binary (only when its hash changed), the built frontend, the
# probe, README.md (a scenario reads it). Once: this machine's fonts, with the same
# `monospace` preference, so the cell and the fallback glyphs are measured on the faces
# the fault was seen with — a runner's own defaults resolve `monospace` elsewhere.
# The verdicts and kept screenshots come back to e2e/desktop-bench/out/probe-remote.
set -eu
: "${RITE_RUNNER:?RITE_RUNNER=user@host}"
KEY=${RITE_RUNNER_KEY:-$HOME/.ssh/rite_runner}
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$REPO/e2e/desktop-bench/out/probe-remote
SSH="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15"
R='$HOME/rite'

[ -x "$REPO/target/debug/rite" ] || { echo "no target/debug/rite — cargo build -p rite-desktop in rite-ci" >&2; exit 1; }
[ -f "$REPO/apps/desktop/dist/index.html" ] || { echo "no apps/desktop/dist — pnpm --filter desktop build" >&2; exit 1; }

# The binary is 350 MB: sent only when it is not already there.
local_sum=$(sha256sum "$REPO/target/debug/rite" | cut -d' ' -f1)
remote_sum=$($SSH "$RITE_RUNNER" "sha256sum $R/target/debug/rite 2>/dev/null | cut -d' ' -f1" || true)
if [ "$local_sum" != "$remote_sum" ]; then
  echo "sending the binary"
  tar -C "$REPO" -cf - target/debug/rite | zstd -q -3 -T0 \
    | $SSH "$RITE_RUNNER" "mkdir -p $R && zstd -dq | tar -C $R -xf -"
fi

echo "sending the frontend and the probe"
$SSH "$RITE_RUNNER" "rm -rf $R/apps/desktop/dist $R/apps/desktop/src $R/docs $R/e2e && mkdir -p $R \$HOME/soak"
# docs/ and the frontend's sources too: the soak's conversation asks Claude to read them.
tar -C "$REPO" -cf - apps/desktop/dist apps/desktop/src docs README.md \
    e2e/desktop-bench/host.py e2e/desktop-bench/agent.js e2e/desktop-bench/tui-glyphs.py \
  | zstd -q -T0 | $SSH "$RITE_RUNNER" "zstd -dq | tar -C $R -xf -"

# All of them, CJK included: here ⎿ falls back to Noto Sans Mono CJK, drawn 14px wide.
# The fallback order lives in fontconfig's conf.d, which differs between distributions:
# the faces alone gave ⎿ another font than here. So this machine's rules go too (links
# followed), and replace the runner's.
FONTS_REV=4
# A recorded terminal stream for wheel-replay (kept out of the repo: it is a real session).
if [ -n "${RITE_REPLAY_FILE:-}" ]; then
  $SSH "$RITE_RUNNER" "cat > $R/replay.txt" < "$RITE_REPLAY_FILE"
fi

if ! $SSH "$RITE_RUNNER" "grep -qx $FONTS_REV \$HOME/rite-fonts/rev 2>/dev/null"; then
  echo "sending this machine's fonts and font rules (once)"
  $SSH "$RITE_RUNNER" 'rm -rf $HOME/rite-fonts && mkdir -p $HOME/rite-fonts'
  tar -C /usr/share -cf - fonts | zstd -q -T0 \
    | $SSH "$RITE_RUNNER" "zstd -dq | tar -C \$HOME/rite-fonts -xf -"
  tar -C /etc/fonts -chf - conf.d | $SSH "$RITE_RUNNER" "tar -C \$HOME/rite-fonts -xf -"
  # Written on the runner, where $HOME is the runner's.
  $SSH "$RITE_RUNNER" 'cat > $HOME/rite-fonts/fonts.conf' <<'XML'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <!-- this file replaces the system one: its fonts are the probe's only fonts -->
  <include ignore_missing="yes" prefix="relative">conf.d</include>
  <dir prefix="relative">fonts</dir>
  <cachedir prefix="xdg">fontconfig-rite</cachedir>
  <rejectfont><glob>/usr/share/fonts/*</glob></rejectfont>
  <alias binding="strong"><family>monospace</family><prefer><family>Noto Sans Mono</family></prefer></alias>
</fontconfig>
XML
  # tar keeps the directories' dates, and fontconfig trusts a cache whose directory date
  # has not moved: rebuilt by force, or the fonts sent are not the fonts used.
  $SSH "$RITE_RUNNER" 'rm -rf ${XDG_CACHE_HOME:-$HOME/.cache}/fontconfig-rite && FONTCONFIG_FILE=$HOME/rite-fonts/fonts.conf fc-cache -f'
  $SSH "$RITE_RUNNER" "echo $FONTS_REV > \$HOME/rite-fonts/rev"
fi

rm -rf "$OUT"
mkdir -p "$OUT"
status=0
# The session's own Wayland, DBus and runtime dir: what a program started in it would get.
# shellcheck disable=SC2016
# A soak runs for RITE_SOAK_MINUTES; the ceiling then leaves it half an hour to finish.
LIMIT=${RITE_RUNNER_LIMIT:-$(( ${RITE_SOAK_MINUTES:-150} + 30 ))m}
$SSH "$RITE_RUNNER" RITE_RUNNER_LIMIT="$LIMIT" RITE_SOAK_MINUTES="${RITE_SOAK_MINUTES:-60}" \
  RITE_SOAK_SEED="${RITE_SOAK_SEED:-}" RITE_PROBE_SIZES="${RITE_PROBE_SIZES:-}" \
  RITE_WHEEL_REPS="${RITE_WHEEL_REPS:-}" RITE_PROBE_CSS="${RITE_PROBE_CSS:-}" \
  RITE_PROBE_APPENV="${RITE_PROBE_APPENV:-}" \
  sh -s -- "$@" <<'RUN' || status=$?
export XDG_RUNTIME_DIR=/run/user/$(id -u)
export WAYLAND_DISPLAY=wayland-0 DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus
export FONTCONFIG_FILE=$HOME/rite-fonts/fonts.conf
export RITE_PROBE_OUT=$HOME/rite/out RITE_PROBE_BACKEND=kde RITE_SOAK_MINUTES RITE_SOAK_SEED
for v in RITE_PROBE_SIZES RITE_WHEEL_REPS RITE_PROBE_CSS RITE_PROBE_APPENV; do eval "[ -n \"\${$v}\" ] && export $v || unset $v"; done
rm -rf "$RITE_PROBE_OUT"
# A ceiling for the whole run, and TERM (which the probe turns into closing its window
# and keyboard) rather than a run left behind on the runner if this connection drops.
cd "$HOME/rite" && exec timeout -s TERM "${RITE_RUNNER_LIMIT:-3h}" python3 -I e2e/desktop-bench/host.py "$@"
RUN
$SSH "$RITE_RUNNER" 'tar -C $HOME/rite/out -cf - . 2>/dev/null' | tar -C "$OUT" -xf - || true
echo "evidence: $OUT"
exit "$status"
