# RITE Security Model

This document outlines the security architecture, threat model, and best practices for RITE.

## Security Principles

1. **Zero-Knowledge Architecture**: Sync servers (if used) never see unencrypted data
2. **Defense in Depth**: Multiple layers of protection
3. **Secure by Default**: Strong security settings out of the box
4. **User Transparency**: Clear communication about security trade-offs
5. **Privacy First**: User controls their data and where it's stored

## Cryptography Stack

### Key Derivation

#### Local vault

- **Algorithm**: Argon2id v1.3 (RFC 9106)
- **Parameters**: 64 MiB, 3 passes, 4 lanes (RFC 9106's second recommended option)
- **Salt**: 128-bit (16 bytes), random, renewed at every re-key
- **Output**: 512 bits, split in two halves:
  - the first 32 bytes are the master key, which never leaves memory;
  - the last 32 bytes are the verifier key, of which only the SHA-256 is stored, compared
    in constant time at unlock.

The two halves are independent outputs of the KDF, so what is stored says nothing about the
key: a copy of `vault.db` has to be attacked through Argon2id, guess by guess. The stored
value reads `rite-kdf2$m=65536,t=3,p=4$<digest>`, with the salt in its own column.

**Fixed in 0.3.3.** Up to 0.3.2 the vault stored the PHC string of `Argon2::default()`
(19 MiB, t=2, p=1) over the master password and its salt, and derived the master key from
the same computation: the hash in the file WAS the key, so anyone holding a copy of the file
could decrypt everything in it without the password. This document also claimed 64 MiB / t=3
/ p=4 at the time; the code used the defaults.

A vault in that format is re-keyed on its next successful unlock: every connection, every
local collection key and every vault document is re-sealed under the new key, with the new
verifier and salt, in one SQLite transaction, then the WAL is checkpointed so the old
verifier leaves the files. If the re-key fails, the transaction rolls back, the unlock still
succeeds with the old key, and the next unlock tries again. Each vault file migrates on its
own unlock. A copy of the file taken before the re-key stays as exposed as it was: change the
master password, and the secrets it holds, if such a copy may exist.

**Downgrade.** Once re-keyed, a vault no longer opens in Rite 0.3.2 or older. The stored
value is deliberately not a PHC string: those versions fail to parse it and report an
unreadable hash, not a wrong password, and neither their unlock nor their password change
writes anything to the vault. A vault written by a format newer than the running Rite is
refused the same way.

#### Server accounts

**The client decides the minimum cost** (ADR 0029). `prelogin` hands back the account's
salt and Argon2 parameters, and those parameters are an instruction coming from the party
this design distrusts: a compromised server answering `mem: 8, iter: 1` would receive an
auth hash it could brute-force back to the password offline. So the client refuses anything
below the OWASP baseline it registers with (19 MiB, t=2, p=1), says so instead of reporting
a bad password, and sends nothing. A server asking for MORE is honoured. The server also
refuses to store weak parameters, which protects a client that has no floor of its own
rather than the attack above.

**Rationale**: Argon2id is the winner of the Password Hashing Competition and provides excellent resistance against both GPU and side-channel attacks.

### Symmetric Encryption
- **Algorithm**: ChaCha20-Poly1305 (AEAD)
- **Key Size**: 256-bit
- **Nonce**: 96-bit, randomly generated per encryption

**Rationale**: ChaCha20-Poly1305 is faster than AES-GCM on systems without hardware AES support and provides authenticated encryption.

### File Encryption (Sync/Export)
- **Tool**: age (Actually Good Encryption)
- **Key Type**: Asymmetric (X25519) or symmetric
- **Format**: Standard age format with armor

**Rationale**: age is a modern, simple, and secure alternative to GPG with a much smaller attack surface.

## Threat Model

### In Scope

#### Physical Access to Unlocked Device
**Threat**: Attacker gains physical access while app is unlocked

**Mitigations**:
- Auto-lock after configurable inactivity (default: 15 minutes)
- Lock on system sleep/screensaver (configurable)
- Option to close SSH sessions on lock
- Clipboard auto-clear (configurable)

#### Physical Access to Locked Device
**Threat**: Attacker has physical access to locked laptop/storage

**Mitigations**:
- Database encrypted at rest with master key
- Master key derived from strong password (Argon2id)
- Sensitive data zeroized from memory when locked
- No plaintext credentials on disk
- On Unix the vault, its journal, its lock and its backups are 0600, and the desktop's data
  directory is 0700 with `device.json` and `vaults.json` 0600: the vault is encrypted, but its
  known hosts, settings and the list of vaults are not. Files an earlier version created under
  the umask are narrowed at launch, a vault when it is opened

#### Network Attacks
**Threat**: Man-in-the-middle, network sniffing

**Mitigations**:
- SSH's built-in encryption and authentication
- Host key verification (SSH), trust on first use, recorded in `known_hosts`. Every
  saved machine is verified, wherever it is opened from: a request that names the
  collection item it came from is verified whatever else it asks, and so is every
  request on an instance that refuses typed hosts. Only Quick SSH — a host typed into
  its dialog — records a key unasked, and only for a host with no key stored: a
  different key is refused as changed, never written over the one verified. A
  connection made by the desktop client checks the client's own `known_hosts`, a
  connection made by a server checks that member's. A dashboard card or a discovery never raises the trust dialog:
  an unknown key fails it with "host key not trusted yet"
- Trust promotes the key whose fingerprint the dialog showed, or nothing. The key on hold
  is one per host and any later attempt on that host replaces it; when it no longer
  matches, nothing is trusted and the dialog shows the key that is on hold now. An answer
  to a prompt this client holds is never sent on to an attached instance, a refusal no
  more than a Trust
- A keyboard-interactive answer (a 2FA code, a PAM password) reaches the challenge that
  asked for it and nothing else. A challenge waits two minutes; its dialog then closes, and
  a late answer to it is refused here, never sent on to an attached instance
- OpenSSH host **certificates are refused**: Rite recognises a host by its key and
  holds no certificate authority to validate a signature against, so accepting one
  would silently turn "I know this host" into "I trust whoever signed for it" —
  a different promise from the one shown when the user clicked Trust
- A machine's directory listing does not decide where a copy lands: a listed name that is
  not one path component (`../x`, `a/b`) refuses the whole copy of that folder before
  anything is written, and every path a copy creates is checked, lexically, to stay under
  its destination. An archive from a machine is unpacked by a `tar` that refuses `..` and
  absolute names
- No credentials sent over network in plaintext
- Sync data encrypted before transmission (E2E)

#### Sync Server Compromise
**Threat**: Attacker gains access to sync server

**Mitigations**:
- End-to-end encryption (server only sees encrypted blobs)
- Zero-knowledge architecture
- User can self-host sync backend
- Multiple sync backend options (Git, S3, WebDAV)

#### Brute Force Attacks
**Threat**: Attacker attempts to brute force master password

**Mitigations**:
- Argon2id at 64 MiB, 3 passes, 4 lanes for the local vault
- Nothing stored that lets a guess be checked faster than one Argon2id run
- Password strength indicator and requirements
- No password recovery (by design)

#### Malware on User's System
**Threat**: Keylogger, memory scraper, malicious process

**Mitigations**:
- Memory zeroization for sensitive data (using `zeroize` crate)
- mlock() to prevent swapping of sensitive pages (Phase 2, Linux)
- Limited attack surface: no credentials stored in plaintext
- **Note**: Local malware with root/admin access is largely unstoppable

### Out of Scope

#### Remote Code Execution
We assume the RITE binary itself is trusted and not compromised. Users should:
- Download from official sources
- Verify PGP signatures (when available)
- Build from source if needed

#### Advanced Persistent Threats (APT)
State-level actors with physical access to hardware or ability to compromise the OS are out of scope.

#### Side-Channel Attacks
Timing attacks, power analysis, and similar advanced techniques are mitigated where possible but not the primary focus.

## Data Storage

### Local Database
- **Location**: `~/.local/share/rite/vault.db` (Linux)
- **Format**: SQLite
- **Encryption**: Individual field encryption with ChaCha20-Poly1305
- **Master Key**: Stored in memory only (derived from password on unlock)

### Sensitive Data
The following are encrypted before storage:
- Host passwords
- SSH private keys (if imported)
- Connection details (optional: can be plaintext for quick access)
- Sync credentials

### Metadata (Not Encrypted)
- Protocol types
- Last connection timestamp

**Rationale**: what the database must index without a key. A machine's own record — its
name, its host, its labels — is **not** in this list: it lives inside the collection's
item, sealed under that collection's items key (ADR 0016), and the search runs on what the
client has already opened.

### Copying the vault is not exporting it

`vault.db` is one file and copying it is a **complete** backup: everything is in it,
sealed, including what Rite remembers about conversations. A copy is worth exactly what
the master password is worth.

| what you want | what to do |
|---|---|
| a snapshot before a risky operation | **copy the file** |
| the same vault on another computer of yours | **copy the file** — but open it in one place at a time |
| give machines or collections to somebody else | **export** — never hand over the file |

Two reasons the copy is the wrong gesture for the third row. It carries **everything**,
including every credential and every byte your master password reaches; and two people
opening copies of one vault diverge with no merge and no warning — the last write wins, as
it does for every document Rite keeps.

An export is a document of what you chose to bring over: machines, collections, the
vocabulary and the workspace document. It does not carry the names, colours and labels you
gave to **conversations**: those are discovered on a host rather than stored as records,
so they stay with the vault that read them (docs/ROADMAP.md says why).

### Keyring Integration
- **Linux**: Secret Service API (GNOME Keyring, KWallet)
- **macOS**: Keychain (Phase 2)
- **Use Case**: Store master password (opt-in) or sync credentials

## Where Commands Run (the two execution loci)

The same feature can execute in two different places depending on the shell, and the security
consequences differ. This is worth stating plainly because the UI looks identical in both.

### The desktop client

A desktop client runs its own local rite-server. `served_locally` routes
`/api/terminal/ssh`, `/quick-ssh`, `/exec` and `/exec-quick`, SFTP, transfers and agent
discovery to **that local server**, even when the client is attached to a remote one (ADR 0011
§4, ADR 0012). So:

- The SSH connection is opened from the user's own machine and its own network position.
- A remote rite-server never sees the target, the credentials, or the command output.
- Everything else (collections, members, the vault blobs) is proxied to the remote server as
  ciphertext.

**Port forwards are the exception.** `/api/forwards` is proxied: in a remote context the
instance opens a forward, as it does for the web UI, so it is handed that forward's target and
credentials for as long as it runs, and checks the host key against the member's known hosts
on the instance. Its trust prompt is the instance's, and an answer this client has nothing
pending for is sent on to it.

### The web UI

A browser cannot open an SSH connection. The **remote rite-server** does it. The browser holds
the keys, decrypts the target (`host:port`, credentials) client-side, and hands it to the server
per request — exactly as it already does to open a terminal. So, for that call's duration, the
server sees the host and the credentials it was given. It stores nothing of them: the vault stays
ciphertext, no key is persisted server-side, and zero-knowledge is unaffected — nothing that is
*stored* becomes readable. What exists is a window during which the server handles plaintext it
was handed in order to do the work it was asked to do.

A shell on the instance itself, and a machine's pre-connect hook run there, are different: they
run on the server's own machine, as its user. Both are refused unless the administrator turns them
on (`allow_instance_shell`, `allow_instance_preconnect`, off by default), and once on they are open
to every account. Whatever such a process starts inherits only a working shell's environment —
the server's `RITE_*` configuration, the bootstrap password and `SSH_AUTH_SOCK` are stripped.

A user who can open a shell on a host through the web UI can already run any command in it by
hand. The dashboard's container and service cards therefore expose nothing new **in kind**; what
they change is **volume and rhythm** — a terminal is one act, a dashboard refreshes.

### Governance of the probing cards (ADR 0019)

Because the cost differs per shell, the two halves are governed separately, through
`dashboard_policy { webui, clients, minInterval }` (admin console → Instance → Client
capabilities), narrowable per device by the user's own setting. Most-restrictive-wins.

`minInterval` is the floor between **automatic** refreshes: an open dashboard re-runs those
two cards on its own, never faster than the server's floor and never faster than the
client's own floor of 15s either — a server cannot talk a client into hammering a host.
Polling stops when the dashboard is closed and is skipped while the window is hidden, so
the traffic is bounded by who is actually looking.

The two halves are **not equally strong**, and we do not claim otherwise:

- **`webui: false` is enforcement.** The browser cannot execute; the server refuses; nothing
  runs.
- **`clients: false` is policy.** An attached client holds the decrypted host and its own network
  path, and the remote server never sees the request. The official client honours the setting by
  hiding the cards; a modified client could ignore it — the same caveat ADR 0017 states for
  active health-checks. Its value is that it stops the traffic in normal use, removes the trigger
  from the UI so nobody fires it by accident, and records an auditable statement of intent.

Only the cards that execute on a host are governed. Overview, port forwarding and the collection
Board touch no host and are never gated.

### Governance of agent discovery (ADR 0022)

`agent_policy { webui, clients }` governs **looking**: discovery, the detail panel's live
read of one conversation's directory, and reading what is in effect on a machine. Same two halves, same strengths as above, and no `minInterval` — the
user picks a machine and asks, so there is no automatic refresh to floor.

**Removing a conversation answers to the same key, and there is no second switch.** The
manager can delete one — the tool's own transcript, on the machine it was read on — and
that is not a separate decision for an administrator: anyone who can open a terminal pane
on a machine can type `rm` into it, so a `manage` half would hide a button and change
nothing. What it would do is read as a confinement while being none. The three `manage`
routes therefore sit behind `agent_policy` exactly as the three `probe` routes do, and
`e2e/agent-policy-check.mjs` holds both pairs.

The command is built on the client, where the one check that matters lives: the path has
to be named by the conversation's own id (`agentRemoveCmd`), so a parser that drifted
produces no command rather than a command that removes something else.

Its own key rather than `dashboard_policy`, because allowing `docker ps` is not the same
decision as allowing a home directory to be enumerated, and an administrator must be able
to make them separately.

**Running an agent is not governed, and that is a decision.** A server cannot stop it:
anyone who can open a terminal pane on a machine can type `claude --resume <id>` there
themselves, and an agent runs under the SSH account the user already had. A switch would
hide a button, be relied on, and change nothing. The place to stop agents is the host — do
not install the CLI, or constrain the account that would run it.

Neither exec gate is a confinement either. Both routes take the command from the caller,
and so does the one that opens a session. What they decide is whether Rite generates that
traffic and reads those files on the user's behalf.

### Labels: the scope is the confidentiality decision (ADR 0016)

A label is a word somebody puts on a machine or a conversation. Three scopes, and which one
a word is in decides who may read it:

- **instance** — a plaintext row, read by every member, written by an administrator
  (`PUT /api/admin/labels`; `GET /api/labels` is open to any authenticated caller). In the
  clear deliberately: a word everyone may read and use has nothing to hide from the server,
  and sealing it under a key every member holds would buy a key rotation path on every
  member removal and no secrecy. On a **local vault** the same scope exists — a vault is an
  instance of Rite with collections under it — and is sealed under the master key instead,
  because there the only reader is the owner.
- **collection** — in the collection's own header, under its meta key. Read by its members
  and nobody else, and it **never travels upward**: a collection's vocabulary cannot become
  instance-wide. This is where a sensitive word belongs.
- **personal** — the marks document, on the supports ADR 0022 §6 names.

**What is labelled is always sealed, whatever the word's scope.** A machine lives in a
collection and a collection is encrypted, so `pci` may be a word the whole instance shares
while *which machine wears it* is readable only by that collection's members. The scope
governs the vocabulary; it never governs the assignment.

**The search is therefore client-side, by necessity.** A label names a project, a customer,
a person, and it is sealed inside the record it is on. An index the server could query is
the one thing this model does not allow, so the box searches the already-decrypted list on
screen.

### A host the caller named (`allow_quick_ssh`)

What **is** a boundary. A request may name a host instead of a saved connection, and on a
deployed instance the server is what opens the connection. `allow_quick_ssh` is off by
default; a saved target gets through by proving where it came from — the collection item
it was decrypted from, checked against this caller's membership.

The proof is membership, not provenance: a member who may create collections can make one,
add any host to it and present that item. `allow_quick_ssh = false` is a boundary only on an
instance where `collection_policy.allowCreate` is also false.

Four routes take a host from the caller: a session, a one-shot command, an agent probe,
and a port forward. The check lived in the first, and the other three were each written
from the shape of one that did not have it — so an instance with the setting off still
lent any authenticated member the server's network position. One function answers for all
four now (`ad_hoc_target_allowed`), and `e2e/server-authz-check.mjs` holds every one.

The member supplies the credentials, so this was never about a stolen secret. It is about
reach: what the server gets to and the member does not.

The other half of the same question is a saved id. The two routes that take one answered
`Application is locked` on a deployed instance — held by that instance having no vault
key rather than by a rule, and the connection table has no owner column. They refuse
outright now, and name the route that does work.

## Configuration Security

### Master Password
- **Minimum Length**: 12 characters (enforced)
- **Strength Meter**: Real-time feedback
- **Recovery**: None (by design - user must backup)
- **Reset**: Delete vault (data loss)

### Auto-Lock Settings
```toml
[security]
auto_lock_minutes = 15      # Lock after inactivity
lock_on_sleep = true         # Lock when system sleeps
close_ssh_on_lock = false    # Keep sessions alive (default)
clear_clipboard_seconds = 0  # 0 = disabled, >0 = auto-clear
```

### SSH Key Management

A key means one of two things, and the difference is about **who can open a machine**, not
about where a file sits (ADR 0028):

| | Carried in the record | Standing on the machine |
| --- | --- | --- |
| The record holds | the key's text, sealed | a path, and no secret |
| Who can open it | any member of the collection | a member who has that file, there |
| The host records | one identity for everyone | one identity per person |
| Reachable from | a browser and a desktop client | a desktop client only |

Carried is the default: it is the only support that works in every context. A team that
wants per-person identity chooses the other, and a key carried is a key **shared** — every
member who can decrypt the collection holds it, because they must in order to connect.

A path is read by whichever process opens SSH. In a desktop window that is the member's own
computer; in the web UI it would be the server's container, so the server **refuses** a key
path in accounts mode rather than reading its own filesystem — a file an administrator put
there would authenticate every account that can read the record.

`allow_secret_storage = false` removes the carried support, which makes key authentication
desktop-only on that instance. The form is where that is enforced: the record is sealed
before it leaves, so the server cannot inspect it afterwards.

- **Passphrases**: encrypted with the master key, or asked at each connection (ADR 0024 §4)
- **Agent**: `SSH_AUTH_SOCK`, native shell only — no path, nothing stored, hardware keys.
  A server with accounts refuses agent authentication (target and hops) for the same reason
  it refuses a key path: its agent is the server's own, and would sign for any account.

## Sync Security (Phase 2+)

### End-to-End Encryption Flow
```
1. User unlocks vault with master password
2. Master key derived via Argon2id
3. Vault data encrypted with age (using derived key)
4. Encrypted blob pushed to sync backend
5. On other device: pull blob → decrypt with same master password
```

**Server never sees**:
- Master password
- Decrypted vault data
- SSH credentials
- Connection details

### Sync Backends
All backends support E2E encryption:
- **Git**: Encrypted file committed and pushed
- **S3**: Encrypted blob uploaded
- **WebDAV**: Encrypted file synced

## Logging and Debugging

### Production Logs
- **Location**: `~/.local/share/rite/logs/`
- **Contents**: Events, errors, connection attempts
- **Excluded**: Passwords, private keys, command output with secrets

### Debug Mode
- **Opt-in only**: `RITE_DEBUG=1` or config flag
- **Warning displayed**: "Debug mode may log sensitive data"
- **Use case**: Development and troubleshooting only
- **Not for production**

### `RITE_TRACE_INPUT=1` — terminal input, in hexadecimal

Logs every byte the browser sends to a terminal session, as hex and as text. **That
includes passwords**, because a password typed at a prompt is terminal input like any
other.

It exists because the desktop webview's input method cannot be reproduced anywhere else:
Playwright drives Chromium and WebKit, and **neither engine exposes an input method**, so
no browser test can see what WebKitGTK does with a dead key. When accented input
misbehaves, the bytes that actually arrive are the only ground truth.

- Off unless the variable is exactly `1`, read once at startup
- The server logs a warning naming the exposure when it starts with it on
- Never a setting, never a configuration key — an environment variable is deliberate,
  and leaves no state behind to forget about
- Unset it as soon as the trace is captured

## Security Checklist (Pre-Release)

- [ ] All dependencies audited (`task audit`, and it must print `every check ran` —
      `cargo audit` alone exits 0 when the yanked-crate check could not run, when it
      finds a yanked crate, and when it never started; `pnpm audit` is thresholded at
      `high` there and nowhere else)
- [ ] Crypto implementation reviewed
- [ ] No hardcoded secrets or test credentials
- [ ] Proper zeroization of sensitive data
- [ ] Input validation on all API endpoints
- [ ] SQL injection prevention (parameterized queries)
- [ ] XSS prevention in frontend
- [ ] CSP headers configured
- [ ] File path traversal prevention
- [ ] Fuzzing of parsers (SSH config, theme JSON, etc.)
- [ ] Third-party security audit (recommended)

## Vulnerability Reporting

**Do NOT open public GitHub issues for security vulnerabilities.**

Contact: [Your email or security contact]

Include:
- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

We aim to respond within 48 hours and will coordinate disclosure timeline.

## Best Practices for Users

1. **Use a strong master password** (16+ characters, unique)
2. **Backup your recovery key** (print or store securely offline)
3. **Enable auto-lock** (don't leave unlocked unattended)
4. **Use SSH keys over passwords** when possible
5. **Verify host keys** on first connection
6. **Self-host sync** if you handle highly sensitive servers
7. **Keep RITE updated** for security patches
8. **Don't log credentials** (disable debug mode in production)

## Upgrading to 0.2.9: two files 0.2.8 left in the clear

0.2.8 and earlier kept a conversation's names, colours and labels — the marks document
and the harvested vocabulary — in two JSON files beside the configuration:

```
~/.config/rite/marks.json
~/.config/rite/labels.json
```

0.2.9 does not write them any more. A labelled conversation names a project and a
customer, so those belong under a key: with a vault they are sealed in it, on a server
they are sealed per account, and a window with NO vault keeps neither (ADR 0022 §6, as
0.2.9 amends it).

**It does not delete the files it already wrote**, and that is a decision rather than an
oversight: deleting a file nobody asked Rite to delete is not something an upgrade should
do quietly, and no installation of 0.2.8 is known to be in use. If one of yours is,
**remove those two files by hand after upgrading** — Rite no longer reads them, so nothing
is lost but the plaintext.

## Upgrading to 0.3.2: snippets move into the vault

0.3.1 and earlier kept the snippets library on the device, in the clear: `device.json`
in the desktop shell, the browser's `localStorage` on the web. A saved command can name a
host, a path or a token, so 0.3.2 keeps it where the marks are: sealed in the local vault,
or sealed per account on a server (`user_documents`, migration 029). With no vault there
is no library.

The device's library is merged once into the first library that opens, whatever it
already holds: a snippet with the same name and command is skipped, one with the same name
and another command is added beside it. The device copy is removed only after the merged
library is saved, so a second device upgrading later adds its commands rather than
keeping them on disk where nothing shows them. Nothing is left to delete by hand.

A kept library this build does not read (damaged, or written by a later version) is left
as it is: shown as unavailable, never written over, and nothing is merged into it.

## Upgrading to 0.3.3: a saved server address is checked when it is used

A desktop client accepts a server address over `https`, or over `http` on this machine's
own loopback only. Before 0.3.2 the loopback test matched a prefix, so
`http://localhost.example.com` passed; 0.3.2 fixed the test for new entries but kept the
ones already saved. 0.3.3 checks an entry again when it is activated: one that no longer
passes is refused, the window stays on the local vault, and the session token never travels
to it. Edit the address to `https://…` (or remove the entry) to use it again.

## Future Security Enhancements

- [ ] Full database encryption (alternative to field-level)
- [ ] Hardware security key support (YubiKey, etc.) - Phase 4+
- [ ] Biometric unlock (Touch ID, Face ID) - macOS Phase 4+
- [ ] Encrypted audit logs
- [ ] Rate limiting for password attempts
- [ ] Canary tokens for breach detection
- [ ] Reproducible builds

## References

- [RFC 9106 - Argon2](https://datatracker.ietf.org/doc/html/rfc9106)
- [age encryption](https://age-encryption.org/)
- [ChaCha20-Poly1305](https://datatracker.ietf.org/doc/html/rfc8439)
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
