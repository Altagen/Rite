# Upgrading

## To 0.3.3

0.3.3 is a security release. Most of it needs nothing from you; what follows does.

### The desktop and its local vault

- **The vault is re-keyed on its first unlock.** The master key is now derived with
  Argon2id at 64 MiB, 3 passes, 4 lanes, and the value stored in `vault.db` is no longer
  the key itself. Saved machines, collection keys and vault documents are re-sealed in one
  transaction; if that fails, nothing changes and the unlock goes on with the old key.
- **No going back to 0.3.2 with that vault.** 0.3.2 cannot read the new verifier: it
  answers `Invalid stored password hash` and writes nothing. Keep a backup of `vault.db`
  from before the upgrade if a downgrade has to stay possible.
- **A copy of `vault.db` made before 0.3.3 is readable without the password.** Up to 0.3.2
  the stored hash was the key. If a copy of the file may have left your control (a backup,
  a synced folder, a shared disk), change the master password after upgrading, and rotate
  the secrets it held: SSH passwords, key passphrases, tokens.
- **Host keys.** Trust now names the fingerprint the dialog showed; if another key is on
  hold by then, nothing is trusted and the dialog shows the new one. A key that differs
  from a stored one is refused everywhere, Quick SSH included: forget the old key in
  Settings → SSH, then connect again.
- **A desktop in a server context** keeps its local terminal, its pre-connect hooks, its
  `~/.ssh/config` import, its master password, its layouts file, its snippets and its
  host-key mode to this machine. An instance supplies none of them.
- **A local terminal runs a shell**: one Rite offers, or one listed in `/etc/shells`. A
  custom shell outside both is refused; add it to `/etc/shells`.
- The data directory is now `0700`, and `vault.db`, `device.json` and `vaults.json` `0600`.
  Files left broader by an earlier version are narrowed at launch.

### An instance

- **The web UI's shell and pre-connect hook are off.** A terminal opened from the web UI
  runs on the Rite server, as its user; a pre-connect hook from the web UI runs there too.
  Both stay off until an administrator turns them on: console → Instance, or
  `allow_instance_shell` / `allow_instance_preconnect` in `rite.toml` or `RITE__*`
  ([SERVER.md](SERVER.md)). A desktop's own local terminal and hooks are not affected.
- **No authentication means loopback only.** A server without accounts refuses to start on
  a non-loopback address. The image now sets `RITE_ACCOUNTS=1`; a server run in another
  container needs `RITE_ACCOUNTS=1` too. With accounts, plaintext HTTP on `0.0.0.0` needs
  TLS or `RITE_ALLOW_INSECURE_HTTP=1`: the compose files set it, a bare `docker run` of the
  image has to.
- **Caddy deployments: recreate the network once.** `compose.caddy.yml` now gives the
  network a fixed subnet and Caddy the address `172.16.142.10`, the only proxy trusted for
  `X-Forwarded-For`:

  ```sh
  RITE_DOMAIN=rite.example.com docker compose -f deploy/compose.caddy.yml down
  RITE_DOMAIN=rite.example.com docker compose -f deploy/compose.caddy.yml up -d
  ```

  `down` without `-v` keeps the volumes (vault, certificates).
- **The bootstrap password file is `0644`, in a `0700` directory.** A `0600` file is
  unreadable to the server's uid inside the container, and the bootstrap did nothing.
- **Revocation ends what was open.** A password change ends the account's other sessions;
  an administrator's reset, a disable or a delete ends all of them, with their sockets,
  terminals, SFTP sessions and port forwards.
- **Port forwards** are listed and stopped by the account that opened them, the instance's
  administrators, and, for a machine from a collection, that collection's owners and
  editors. Viewers and other accounts see none.
- **A 0.3.2 desktop attached to a 0.3.3 instance** cannot trust a host key the instance
  holds (a port forward's) until it is updated: the instance refuses a Trust that does not
  name the fingerprint.

### What was fixed

Critical

- The hash stored in a local `vault.db` was the vault's key: a copy of the file decrypted it.
- Any member of an instance could reset every account through `/api/auth/reset`, then make
  themselves administrator.

High

- Any account could open a shell on the instance, or run a pre-connect hook there.
- A server without accounts served its whole API on any address it was given, and answered
  any `Host`, which let a DNS-rebound page drive it.
- A remote instance could supply the desktop's layouts, with commands run in local
  terminals at start-up, and name the program the desktop's local terminal ran.
- Trust promoted whatever key was on hold, Quick SSH replaced a verified key, and a saved
  machine opened in a server context accepted any key.
- A member could read any file on the instance through the SSH config import, and sign in
  elsewhere with the server's own SSH agent.
- A folder copy wrote outside its destination when a server listed a name like `../x`.
- Revoking an account left its sessions, sockets and work running.

Medium

- A late keyboard-interactive answer (2FA, PAM) went to the instance; a challenge reached
  every member's dialog.
- Every account listed and could stop every port forward.
- The sign-up limit trusted any `X-Forwarded-For`, and counted an IPv6 client per address.
- Argon2 for server logins ran on the async workers: a burst of logins stalled the server.
- `http://localhost.example.com` passed as loopback, carrying a session token over http.
- The desktop window could be navigated away from its server, and had no CSP; a board link
  card opened `javascript:` and `file:` addresses.
- The data directory and the files beside the vault were readable by every local account.

Low

- CI actions were pinned by tag, and release jobs that built code held a write token.
- The reopen stack kept the command line a closed pane had run.
