#!/usr/bin/env sh
# The glyph probe (host.py) on a throwaway X server in the bench image, with REAL keys.
#
#   sh e2e/desktop-bench/probe-x11.sh [scenario ...]
#   RITE_PROBE_HOSTFONTS=1 sh e2e/desktop-bench/probe-x11.sh ...
#
# The KDE run of host.py is where the fault was seen, and it cannot press real keys
# without typing into the user's other windows. This one can: its own X server, its own
# focus, xdotool. What it does not share with the desktop is the fonts — the image
# resolves `monospace` to a face whose cell is a whole 8px, where this machine's Noto Sans
# Mono gives 8.396px and its symbol fallbacks draw ✻ and ⎿ wider than the cell.
# RITE_PROBE_HOSTFONTS=1 lends the container this machine's fonts, read-only, and the
# same preference for `monospace`, so the arithmetic under suspicion is reproduced where
# real keys are possible.
#
# Needs target/debug/rite (cargo, in rite-ci) and apps/desktop/dist (pnpm, on the host).
set -eu
REPO=$(cd "$(dirname "$0")/../.." && pwd)
IMAGE=${RITE_BENCH_IMAGE:-localhost/rite-ime-fish4:local}
OUT=e2e/desktop-bench/out/probe-x11${RITE_PROBE_HOSTFONTS:+-hostfonts}

[ -x "$REPO/target/debug/rite" ] || { echo "no target/debug/rite — cargo build -p rite-desktop in rite-ci" >&2; exit 1; }
[ -f "$REPO/apps/desktop/dist/index.html" ] || { echo "no apps/desktop/dist — pnpm --filter desktop build" >&2; exit 1; }

FONTS=""
if [ -n "${RITE_PROBE_HOSTFONTS:-}" ]; then
  CONF=$(mktemp)
  trap 'rm -f "$CONF"' EXIT
  cat > "$CONF" <<'XML'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/hostfonts</dir>
  <alias binding="strong"><family>monospace</family><prefer><family>Noto Sans Mono</family></prefer></alias>
</fontconfig>
XML
  # GTK, with no XSETTINGS daemon on Xvfb, hints fully and rounds every advance to a whole
  # pixel; this desktop hints slightly and keeps the fraction. Same setting, from the file
  # GTK reads system-wide (the probe moves XDG_CONFIG_HOME, so not the user one).
  GTKS=$(mktemp)
  printf '[Settings]\ngtk-xft-antialias=1\ngtk-xft-hinting=1\ngtk-xft-hintstyle=hintslight\ngtk-xft-rgba=none\n' > "$GTKS"
  chmod 644 "$CONF" "$GTKS"
  trap 'rm -f "$CONF" "$GTKS"' EXIT
  FONTS="-v /usr/share/fonts:/hostfonts:ro -v $CONF:/etc/fonts/conf.d/99-hostfonts.conf:ro,Z -v $GTKS:/etc/gtk-3.0/settings.ini:ro,Z"
fi

rm -rf "$REPO/$OUT"
# shellcheck disable=SC2086
exec podman run --rm \
  -v "$REPO":/workspace:Z $FONTS \
  -w /workspace \
  -e HOME=/root \
  -e RITE_PROBE_BACKEND=x11 \
  -e RITE_PROBE_OUT="/workspace/$OUT" \
  -e GTK_IM_MODULE=gtk-im-context-simple \
  "$IMAGE" \
  bash -lc 'fc-cache -f >/dev/null 2>&1; python3 -I e2e/desktop-bench/host.py "$@"' probe "$@"
