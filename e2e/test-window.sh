#!/usr/bin/env sh
# A desktop window for trying a build by hand, on a vault that is ready to use.
#
# Everything lives under target/test-window/ (vault, config, cache): the Rite you use every
# day is not touched. Each run starts from a fresh vault holding one collection, "Test",
# with the SSH harness in it (127.0.0.1:2222, `sh e2e/harness-up.sh`), and the services VM
# when its key is there. The vault's password is printed at the end.
#
#   sh e2e/test-window.sh            # the release build: cargo build --release -p rite-desktop
#
# The vault is made by a headless rite-server on the same data directory and registered in
# the desktop's roster (vaults.json), then the window opens on it.
set -e

REPO=$(cd "$(dirname "$0")/.." && pwd)
DIR="$REPO/target/test-window"
PASSWORD="Rite-Test-Window-1!"
PORT=1439
BIN="$REPO/target/release/rite"
SERVER="$REPO/target/debug/rite-server"

[ -x "$BIN" ] || { echo "no $BIN — cargo build --release -p rite-desktop" >&2; exit 1; }
[ -x "$SERVER" ] || { echo "no $SERVER — cargo build -p rite-server" >&2; exit 1; }
[ -f "$REPO/apps/desktop/dist/index.html" ] || { echo "no frontend — pnpm --filter desktop build:frontend" >&2; exit 1; }

# A window left from the last run holds the vault's lock.
pkill -f "^$DIR/rite$" 2>/dev/null && sleep 1 || true

rm -rf "$DIR"
mkdir -p "$DIR/data" "$DIR/config" "$DIR/cache"
cp "$BIN" "$DIR/rite"
cp -r "$REPO/apps/desktop/dist" "$DIR/web"

export XDG_DATA_HOME="$DIR/data" XDG_CONFIG_HOME="$DIR/config" XDG_CACHE_HOME="$DIR/cache"

RITE_ADDR="127.0.0.1:$PORT" RITE_WEB_DIR="$DIR/web" "$SERVER" >"$DIR/setup.log" 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do
  curl -sf "http://127.0.0.1:$PORT/api/health" >/dev/null && break
  sleep 0.2
done

api() { # METHOD PATH [JSON]
  curl -sf -X "$1" "http://127.0.0.1:$PORT$2" -H 'content-type: application/json' ${3:+--data "$3"}
}
id_of() { sed -n 's/.*"id":"\([^"]*\)".*/\1/p'; }

api POST /api/auth/setup "{\"password\":\"$PASSWORD\"}" >/dev/null
COLLECTION=$(api POST /api/local/collections '{"name":"Test"}' | id_of)

machine() { # NAME HOST PORT USER AUTH_JSON
  api POST "/api/local/collections/$COLLECTION/machines" "{\"name\":\"$1\",\"protocol\":\"ssh\",\
\"hostname\":\"$2\",\"port\":$3,\"username\":\"$4\",\"authMethod\":$5,\"color\":null,\"icon\":null,\
\"folder\":null,\"notes\":null,\"sshKeepAliveOverride\":null,\"sshKeepAliveInterval\":null,\
\"preconnect\":null,\"jump\":null,\"forwards\":[],\"hc\":null,\"needsPassword\":false,\
\"needsPassphrase\":false}" >/dev/null
  echo "  machine: $1 ($4@$2:$3)"
}

echo "vault: $DIR/data/rite"
machine harness 127.0.0.1 2222 riteuser '{"type":"password","password":"ritepass123"}'
if [ -f "$HOME/.ssh/rite_runner" ]; then
  machine services 192.168.1.40 22 runner "{\"type\":\"publicKey\",\"keyPath\":\"$HOME/.ssh/rite_runner\"}"
fi

# The desktop opens only the vaults its roster lists; a server alone does not register one.
printf '[{"path":"%s","label":"Test"}]\n' "$DIR/data/rite/vault.db" >"$DIR/data/rite/vaults.json"

kill $SERVER_PID 2>/dev/null || true
wait $SERVER_PID 2>/dev/null || true
trap - EXIT

cd "$DIR"
RITE_WEB_DIR="$DIR/web" setsid nohup "$DIR/rite" >"$DIR/rite.log" 2>&1 </dev/null &
echo "window: pid $! — log $DIR/rite.log"
echo "password: $PASSWORD"
