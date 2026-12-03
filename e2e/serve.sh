#!/usr/bin/env sh
# Launch a fresh rite-server for the e2e harness:
#   - frontend served from disk (RITE_WEB_DIR) so no server recompile per UI change
#   - a throwaway vault under an isolated HOME, wiped each run for a first-run start
#   - no token (dev mode); the guard is exercised separately
set -e

export HOME="${RITE_E2E_HOME:-/tmp/rite-e2e-home}"
# The layouts file lives in the CONFIG dir, which `dirs` reads from XDG_CONFIG_HOME
# before it falls back to $HOME/.config — so pin it, or a run writes its layouts into
# the real one on any desktop that sets that variable. Wiped with the vault, because a
# layout left behind by yesterday's run is a test that passes for the wrong reason.
export XDG_CONFIG_HOME="$HOME/.config"
rm -rf "$HOME/.local/share/rite" "$XDG_CONFIG_HOME/rite"
mkdir -p "$HOME"

# The dist on disk is what gets tested, so it has to be newer than the source.
"$PWD/e2e/dist-fresh.sh"

export RITE_ADDR="127.0.0.1:${RITE_E2E_PORT:-1421}"
export RITE_WEB_DIR="$PWD/apps/desktop/dist"
# Stands in for the desktop shell, whose server shows this computer's files (ADR 0034).
export RITE_E2E_LOCAL_DISK=1

exec "$PWD/target/debug/rite-server"
