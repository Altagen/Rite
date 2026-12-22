#!/usr/bin/env sh
# A second sshd in the harness, on 127.0.0.1:2223, that asks a question mid-handshake.
#
# It takes the e2e key first and then a keyboard-interactive round (two factors, the shape
# of a key plus an OTP). The key holds no password, so rite-core cannot answer the round
# from the record and sends the prompt to the client as `ssh:kbd-interactive` — the path
# the dialog and `/api/ssh/kbd-interactive/respond` exist for. The answer is riteuser's
# password, checked by pam_unix.
#
# Its own PAM service (`PAMServiceName`, OpenSSH 9.8+) with pam_unix alone: the system's
# `sshd` stack runs pam_loginuid, which a rootless container refuses, and the sshd on 2222
# keeps UsePAM=no either way.
#
# Run inside the harness container, after e2e/sshd-setup.sh (riteuser and the keys).
# `sh e2e/harness-up.sh` does both. Idempotent: an sshd already on 2223 is left alone.
set -e
export PATH="/usr/sbin:/sbin:$PATH"

if pgrep -f 'sshd .*-p 2223' >/dev/null 2>&1; then
  exit 0
fi

cat > /etc/pam.d/rite-kbd <<'EOF'
auth     required pam_unix.so
account  required pam_permit.so
session  required pam_permit.so
password required pam_deny.so
EOF

/usr/sbin/sshd -p 2223 \
  -o UsePAM=yes \
  -o PAMServiceName=rite-kbd \
  -o PasswordAuthentication=no \
  -o KbdInteractiveAuthentication=yes \
  -o PubkeyAuthentication=yes \
  -o AuthenticationMethods=publickey,keyboard-interactive \
  -o PermitRootLogin=no \
  -o AllowUsers=riteuser \
  -o PidFile=/run/sshd-kbd.pid

echo "[sshd] keyboard-interactive on 127.0.0.1:2223 (e2e key, then riteuser's password)"
