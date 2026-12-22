#!/usr/bin/env sh
# Bring up the SSH harness the e2e suite connects to — entirely inside a container.
#
# The suite needs a host it can really open an SSH session to (127.0.0.1:2222,
# riteuser/ritepass123), and the dashboard specs need that host to answer `docker ps`
# and `systemctl`. Both of those are root-level changes: a user account, an sshd, two
# commands on PATH. None of them belong on a developer's machine, so they all happen in
# a throwaway container (`rite-ci:local`, the ISO-CI image) that shares the host network
# and mounts the repo read-write at /workspace. Nothing is installed on the host, and
# `podman rm -f rite-sshd` undoes everything.
#
#   sh e2e/harness-up.sh     # idempotent: creates it, or tops up a running one
#   podman rm -f rite-sshd   # tear it all down
#
# The image comes from the repo's Containerfile: podman build -t rite-ci:local -f Containerfile .
set -e

NAME="${RITE_HARNESS_NAME:-rite-sshd}"
IMAGE="${RITE_HARNESS_IMAGE:-rite-ci:local}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"

if ! podman image exists "$IMAGE"; then
  echo "error: image $IMAGE is missing — build it first:" >&2
  echo "  podman build -t rite-ci:local -f Containerfile ." >&2
  exit 1
fi

# A container that is already up keeps its sshd (and the sessions through it) alive; we
# only top up what may be missing, because recreating it would drop connections mid-suite.
#
# UNLESS it has rotted. Every suite leaves sshd processes behind, they accumulate across
# runs, and `MaxStartups 10:30:100` then makes the daemon refuse new connections AT RANDOM.
# It presents as eight SSH tests failing with "Connection reset by peer" while host-key
# verification logs success just above — which reads exactly like a regression in whatever
# was touched that day, and is not. Found on a container six days old holding 552 sshd
# processes. The threshold is generous: a suite in flight is a few dozen, so only a
# genuinely stale container trips it.
STALE_SSHD=${RITE_HARNESS_MAX_SSHD:-120}

running() { [ "$(podman inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = "true" ]; }

# How many sshd processes the container holds, as a bare number and never empty.
# `grep -c` exits 1 when it counts zero, so the `|| true` is what keeps `set -e` from
# ending the script on an idle container; `tr -dc` drops the stray newline and anything
# podman writes when the container is gone. An earlier version put `|| echo 0` on the
# OUTSIDE, which appended a second zero to grep's own and handed `"0 0"` to `[ -lt ]`.
sshd_count() {
  count=$(podman exec "$NAME" sh -c 'ps -e -o comm= | grep -c "^sshd$" || true' 2>/dev/null |
    tr -dc '0-9')
  [ -n "$count" ] || count=0
  echo "$count"
}

if running && [ "$(sshd_count)" -lt "$STALE_SSHD" ]; then
  echo "[harness] $NAME is already running — topping up"
else
  if running; then
    echo "[harness] $NAME has $(sshd_count) stale sshd processes — recreating it"
  fi
  podman rm -f "$NAME" >/dev/null 2>&1 || true
  # --network=host so 127.0.0.1:2222 is the same loopback rite-server dials; the repo
  # is mounted so the scripts (and any edit to them) come from the working tree.
  podman run -d --name "$NAME" --network=host -v "$REPO":/workspace:Z -w /workspace \
    "$IMAGE" bash -lc 'sh e2e/sshd-setup.sh && sleep infinity' >/dev/null
  # Wait for the SETUP, not for the port. Two reasons it cannot be the port alone:
  # `--network=host` means this probe reaches the HOST's loopback, so an sshd left over
  # from the container just removed answers it while the new one is still running apt —
  # and `sshd-setup.sh` creates `riteuser` on its way, after which `agent-stubs.sh`
  # chowns to it. Probing the port alone let that chown run first, and the gate died at
  # step 2 with `chown: invalid user: 'riteuser:riteuser'`, which names neither the race
  # nor the step that lost it.
  i=0
  while [ "$i" -lt 60 ]; do
    # BASH AND NOT SH, because `/dev/tcp` is a bash facility and `sh` here is dash: under
    # `sh` this probe cannot succeed, which is what it had been quietly doing. The loop
    # ran its thirty turns every time and the script printed its ready line anyway, so the
    # wait was decorative — and that is what made the chown race below reachable at all.
    podman exec "$NAME" bash -c \
      'id riteuser >/dev/null 2>&1 && exec 3<>/dev/tcp/127.0.0.1/2222' 2>/dev/null && break
    sleep 1
    i=$((i + 1))
  done
  # And it SAYS SO when it never came up, rather than printing the ready line and leaving
  # the next script to fail with something unrelated.
  if [ "$i" -ge 60 ]; then
    echo "[harness] $NAME never finished e2e/sshd-setup.sh — see: podman logs $NAME" >&2
    exit 1
  fi
  echo "[harness] $NAME started — sshd on 127.0.0.1:2222 (riteuser / ritepass123)"
fi

# The dashboard's cards are agentless: they run one command per card over the SSH
# session and parse its stdout. The container has neither a container runtime nor
# systemd, so without these stubs the cards only ever render their empty state and the
# tables, row actions and wide mode go untested. wave1.spec.ts's dashboard test stays
# valid either way — it asserts a definite answer, not which answer.
podman exec "$NAME" sh -c 'cd /workspace && sh e2e/dashboard-stubs.sh'

# The agent probe is gated on `command -v claude`, so a machine with transcripts and no
# CLI reports the tool absent and reads nothing — which is why the detail panel had no
# end-to-end coverage at all. Same deal as the stubs above.
podman exec "$NAME" sh -c 'cd /workspace && sh e2e/agent-stubs.sh'

# A second sshd, on 2223, that asks a keyboard-interactive question after the key (2FA's
# shape). proxy.spec.ts answers it from a remote context. Started on a top-up too, so a
# container from before it existed gets one without being recreated.
podman exec "$NAME" sh -c 'cd /workspace && sh e2e/sshd-kbd.sh'
