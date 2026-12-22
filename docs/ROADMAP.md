# RITE Roadmap

**This file is what is LEFT to do, by category — nothing else.** An item lives here
until the code does it, and then it is deleted rather than ticked. If you cannot find
something here, it is done.

Which means this file dates nothing. "What shipped, and when" is the tags and the
release notes, generated from the commits by git-cliff — a record nobody writes by
hand and so a record that cannot drift. This one used to carry a `Shipped in 0.2.0`
section and 119 completed items, and by 0.2.4 it was wrong on twenty-four of them:
whole sections of finished work still reading as pending, which made the remaining
scope look twice its real size.

**Product vision:** a hub for a developer's terminals, machines, files and agents — a
modern terminal with native SSH and SFTP, not just an SSH client. It wraps the tools
people already use rather than replacing them. Safe by default, loosenable, never
enforced: the user decides.

**Next:** 0.3.5, macOS without paid signing; then 0.4.0, sessions that outlive the window
(ADR 0035); then 0.4.x, terminal states, supervision and automations, which build on held
sessions.

---

## 🍎 macOS, without anything that costs money (0.3.5)

Both macOS archives ship with every release, and none has ever been run.

- [ ] **A smoke run in `release.yml`**: `rite --version` on an Intel and on an Apple Silicon
      runner, before anything is published. It also proves the arm64 binary carries the
      ad-hoc signature the kernel requires.
- [ ] **`--install` succeeds on macOS** with nothing to write, instead of exiting 2. Ora runs
      it after every install, and shows "Post-install exited 2" over an install that worked.
- [ ] **`INSTALL.md` by hand on macOS**: the macOS archive and `shasum -a 256 -c`, not
      `sha256sum` and the Linux one.
- [ ] **A `.app` bundle**, so Rite opens from Applications and the Dock and not only from a
      terminal (outside ADR 0030's four paths).
- Not now: a Developer ID signature and notarisation, which need a paid Apple account. The
  binary stays unsigned; the quarantine note in `INSTALL.md` stays.


## 🔁 Sessions that outlive the window (0.4.0, ADR 0035)

Local shells held by `rite --hold`, a browser reload offering the server's sessions back,
and a machine's terminals in tmux, screen or herdr with the shell picked from what the
machine offers. Left:

- [ ] **Split presets merge into the snippets library — the release's breaking change.**
      A preset is a named command, and so is a snippet; two libraries for one thing is one
      too many. Layouts reference presets by name (`preset = "Logs"` in `[[layout.pane]]`),
      so 0.4.0 migrates every `[[preset]]` block into the vault's snippets and keeps those
      references resolving (or rewrites them). Smooth from 0.3.x, no data lost.
- [ ] Reattach into the layout the shells were in, not one tab each.
- [ ] `rite attach`: a held shell from any other terminal.
- [ ] A setting to turn holding off (today `RITE_HOLD=0`), and agent panes held too.
- [ ] SSH connections held while Rite is closed; locking the vault ends them unless a
      setting keeps them.
- [ ] tmux through control mode, so its windows are Rite's own panes.
- [ ] herdr through its socket API: workspaces and agent states on the dashboard.
- [ ] zellij as a session backend.
- [ ] `session = "tmux"` and `shell = "zsh"` on a layout's pane.
- [ ] "Open with…" from the library row, as from the new-tab menu.

## 🚦 Terminal states, supervision, automations (0.4.x)

After persistent sessions, in this order, each needing the one before:

1. **States** of a pane: running, idle at its prompt, waiting for a choice, exited,
   crashed, disconnected. Sources: shell prompt marks (OSC 133, with the exit code — the
   semantic shell integration this file used to list on its own), the foreground process,
   output activity, the bell, tool notifications (OSC 9/777, which agent CLIs emit), the
   process's exit code or signal. "Waiting for a choice" stays partly heuristic.
2. **Supervision:** a state badge per tab and pane, activity indicators for panes with new
   output, an overview of every held session, a notification (visual and system) when a
   pane waits for someone, rings its bell or crashes. Shared with the agent manager.
3. **Automations**, rules per pane: "if trigger then action".
   - Triggers, combined: a state, a time or an interval, text visible on screen.
   - Actions: type text or a command, send keys (Enter, Down+Enter, Ctrl+C), notify, stop.
   - Guards, preconfigured: max duration, max actions, min interval, stop on an unknown
     state, a crash or a disconnect, forbidden patterns on screen (`rm -rf`, `DROP`, a
     force push…) that stop and notify. Every action logged with the screen it answered.
   - Runs server-side on held sessions, so it keeps going with the window closed.
   - For agents and for any long unattended program: a guard trips at night, the
     automation stops, nothing is lost.
   - The same rules over a batch of machines, on a schedule, built on the snippets library.

**The user decides, Rite does not enforce.** Safety is documented and on by default at its
strictest; a setting lowers the harness's stiffness, down to none for a user who trusts
their own guards. The danger is stated plainly in the docs (auto-confirming an agent's
prompt bypasses the agent's own safeguard), never imposed. An administrator may still
restrict it on their own instance, as the agent policy does.

---

## 🖥️ Terminal

- [ ] Command history: searchable from the palette, persisted across restarts, and
      later synced across devices. The palette already finds commands, machines, layouts
      and snippets; history is the source it does not reach.
- [ ] Scrollback search with regex — search ships, plain text only.
- [ ] **Terminal graphics**: inline images (sixel and the inline-image protocols, through
      `@xterm/addon-image`) and the WebGL renderer. Unlocks the TUIs that preview images.
- [ ] **Session logging to a file**, and session recording: playback with timing, export as
      asciicast.
- [ ] Variables in snippets (`${VAR}`), asked when the snippet runs. The same mechanism
      would carry per-machine environment variables and variables in layouts.
- [ ] Pane title bars (working directory, connection name, or a custom label).
- [ ] Custom tab icons and colors (visual organization).
- [ ] Configurable pane borders (thickness, color, style).
- [ ] Pane synchronization by selection — the mode ships scoped to a tab's panes, as
      tmux's `synchronize-panes` is; choosing arbitrary panes across tabs is the rest.
- [ ] Tab groups (organize tabs into projects).
- [ ] Terminal screenshot/export (a pane or a tab as an image).
- [ ] Terminal ligatures.

**Snippets: one list per vault** — the local vault's, or a server account's. No group
snippets, no per-machine lists. Moving snippets between vaults is a manual export and
import.

## 🧰 Panes and tools

- [ ] **A floating pane**: one pane above the layout, pinned to a corner, for a monitor or
      a quick shell that should not cost a split.
- [ ] **A per-machine tool catalogue**, generalising the 0.4.0 shells probe: the TUIs a
      machine has installed, offered as one-click panes. Rite installs nothing unasked.
- [ ] An editor pane kind beside terminal, agent and files: right-click "Edit" in the files
      view, without downloading first — CodeMirror 6, syntax by extension, search, saved over
      SFTP (temporary name, renamed into place), refusing to overwrite a file that changed on
      the machine since it was opened.

## 🪟 Several windows of one instance, detachable tabs (later, ADR 0035)

For people with several screens who want to watch everything from Rite.

- [ ] Detach a tab into its own window; move and resize it on another screen; drag it back,
      or a **re-attach button** on the detached window that returns it to the main one.
- [ ] Open a second window of the same instance.
- [ ] Sessions survive the move, no reconnect — which is what ADR 0035 makes possible: a
      session outlives the window.
- Open question, later: lifting "connected to one Rite instance at a time".

---

## 🔒 Security

- [ ] **Throttle logins by address, not only by username** — decided and deferred, see
      ADR 0026. The counter keys on the username, so five failures against one account
      lock it; a single common password tried against a thousand *different* usernames
      meets a fresh counter every time and nothing ever locks. That is password spraying,
      and it is the attack a multi-account server actually meets.
      - The per-instance **trusted-proxy** setting it needed ships (`trusted_proxies`, 0.3.3):
        the default trusts nothing and keys on the socket peer; `deploy/compose.caddy.yml`
        declares its own proxy's fixed address. Signup and token redemption already key on it.
      - [ ] With nothing declared, every client behind an undeclared proxy shares the
            proxy's address, so an address counter there would let one sprayer lock the
            whole instance out. Count by address only when `trusted_proxies` is set — or
            when the peer is the client itself — and say so in the doc.
      - [ ] Address and name keep separate counters and separate verdicts.
      - Deferred on purpose, not forgotten: a misconfigured address throttle is less safe
        than none, and it adds a security setting an administrator has to understand.
        Shipping that in the days before a release is how the regression reaches a real
        instance — so it waits for a release it opens, not one it closes.
- [ ] **A one-time bootstrap token, as an alternative to the password file.** A headless
      first start needs the plaintext password *once*, because the bootstrap derives the
      admin's vault key from it (ADR 0011) — a hash would make an account whose vault
      cannot exist. So `deploy/compose.bootstrap.yml` — the opt-in override, no longer
      wired into the deployment files — holds a live admin password at rest until someone
      empties it, and the mitigations today are its mode, a warning in the log, and the
      fact that nobody who skips the override has a secret at all. The better shape: the
      server prints a single-use token on stdout at first start, that token authorises
      exactly one `create the administrator` call, and it dies with it — no secret at rest,
      and the operator chooses the password. It changes the bootstrap contract (what a
      fresh instance accepts, and from whom), so it needs an ADR before any code.
- [ ] **Delegated access for agents** (later, needs its own ADR: a new attack surface). The
      user grants one agent a revocable extension of their own rights, scoped in the client
      — in collection Homelab, a shell on machine `services` and nothing else. The agent
      gets a real interactive shell through Rite, over an authenticated local API, with no
      credentials in its hands.
      - A grant is bound to one agent conversation, scoped (machine, collection, actions:
        open a shell, run, read output, files…), revocable at any moment; expiry optional.
      - Never more than the user's own rights; credentials stay in the vault.
      - Every action visible — the pane is a normal pane the human can watch and take
        over — and logged. The agent's pane has a state like any other (see above).
- [ ] **The WebSocket token out of the query string.** `/ws` reads `?token=`, because a
      browser cannot set a header on a WebSocket, so the session token lands in proxy and
      access logs. A short-lived, single-use ticket minted over an authenticated request.
- [ ] **Session idle expiry and rotation.** A session token lives until sign-out. Expire it
      after an idle period, and rotate it on privilege changes.
- [ ] **A separate uid for the instance shell.** `allow_instance_shell` (0.3.3, off by
      default) opens a shell as the server's own user, which owns the vault. A dedicated,
      unprivileged account would keep that shell away from the server's files.
- [ ] **Container hardening in `deploy/`.** A `HEALTHCHECK` in the image; `cap_drop: [ALL]`,
      `no-new-privileges`, and `read_only` with a tmpfs for what must be writable, in the
      compose files.
- [ ] **What the 0.3.3 audit proved below the browser.** Each fix has a mutation-checked
      test, but four of them only at unit level: Quick SSH refusing a key that differs
      from the stored one (the harness has one key per `host:port`; a second sshd with
      another key would give it one), the reopen stack dropping a pane's command and Quick
      SSH panes, the port forwards a member is shown, and a board link refused on save.
- [ ] **`mode-nudge-check` reads only literal setting keys.** A switch written through
      `set_switch` (the instance shell and pre-connect ones) escapes it.
- [ ] Secure credential storage review. What wiping an SSH password and passphrase from
      memory after use cannot reach, and nothing in Rust can: the HTTP body that brought the
      value, the buffers serde passed it through, the `String` copy `russh` takes to
      authenticate, and anything a browser held — a JavaScript string is immutable and the
      garbage collector copies it where it likes.

## 📦 Connections and vaults

- [ ] A per-member override for a key PATH, in `deviceStore` (ADR 0028 §3 defers it). The
      record's path is the contract today, which is what makes the guarantee legible — but
      colleagues name their key files differently, so one of them will have to move a file.
      The override weakens nothing (the key is still required); it costs a second place to
      look when a connection fails, which is why it waits for a real complaint.
- [ ] **Export and import a vault** (encrypted) — machines, collections, the vocabulary and
      the workspace document: what lives in the vault AS A RECORD, and reading such a file
      back. **Not what Rite remembers about a conversation.** A machine is imported, so its
      labels work by construction; a conversation is DISCOVERED on a host, so a name keyed
      to `(machine, tool, id)` is a bet on transcripts the import cannot see — and the
      reader has to probe that machine to find the conversations again anyway, which is the
      work the import would have been saving them. Carrying them would buy a machine-id
      remap, an `@local` case that is dead by definition, a partial-import case, and a
      report about rows nobody can check. The screen says it in one line instead: the names
      and labels given to conversations stay on this machine. Reopen it when somebody asks
      for it, and it will be cheap — the enrichments live in the vault (ADR 0022 §6), not in
      a file beside the binary.
      COPYING A VAULT IS NOT EXPORTING, and the difference is deliberate: `vault.db` moved
      to another computer carries its marks, because they are in it. The export is a
      document of what is being brought over, not a copy of the bytes.
      **That difference ships with the feature or the feature is a trap**: a copy carries
      every credential the master password reaches and diverges silently when two people
      open one vault, where an export carries what was chosen. So this item is not done
      until the distinction is in `docs/SECURITY.md` (it is, already), on the screen that
      offers it — Settings, beside the vault's own section — and held by a test. A person
      about to hand a colleague a file needs to be told which gesture they are making.
- [ ] Recovery key generation (QR code + text), and a backup reminder.
- [ ] Advanced search and filter — the label filter and the search over labels ship; this
      is the rest of it (ranges, negation, saved searches).
- [ ] Connection history — `lastUsedAt` is tracked and shown, but nothing keeps a list of
      past sessions, nor their durations.
- [ ] A post-connect hook beside the machine's pre-connect one.

## 📁 Files

- [ ] SCP as a fallback for a server without `sftp-server`.
- [ ] A cap on concurrent transfers per member of an instance, so one member cannot tie
      up the server's bandwidth or its sessions.
- [ ] Dragging a file out of Rite onto the operating system (WebKitGTK has no reliable way).
- [ ] File diff viewer.
- [ ] Synchronized browsing.

## 🤖 Agent Manager

The manager ships (ADR 0022): a view, an agent session as a pane, agents run on a machine
from the library. What is left:

- [ ] **Seed** a new agent with its context automatically, rather than pasting it — the
      directory is passed; the rest is the management layer below.
- [ ] **A turn count: refused, not pending.** It needs the whole transcript, and
      `"type":"user"` is not a turn — on the 1.1 GB one it appears 14 091 times, because a
      tool result carries the same type. There is no cheap honest count to show.
- [ ] **The Tools dialog, writable** — the adapter set is the user's (ADR 0022 §4
      addendum): editing the two commands, turning a tool off, adding a CLI that is not one
      of the seven. Read-only today.
- [ ] **Compare what is in effect across machines** — "this project loads three skills
      on web-01 and two on my laptop" is the same read, answered twice. Still
      read-only, and the natural next step once the single-machine view is real.
- [ ] **The management layer, deliberately after the basics** — stored pre-prompts,
      per-project conventions (a `CLAUDE.md` and its equivalents), pre-arranged agent
      set-ups. This is where a real advantage over running the CLI yourself would sit.
- [ ] Decide what *not* to do — this is adjacent to Rite's purpose, and the risk
      is becoming two half-products instead of one good one.

An AI feature gets looked at before it gets built: on screen, in the app's own preview
(`?shell=desktop`, `?harness=app`, the real components against invented answers), with an
ADR after it and code after that.

---

## 📑 Layouts, themes and the profile

Layouts ship as a DOCUMENT (`~/.config/rite/layouts.toml`, or a copy sealed on a server
account, ADR 0027), and Settings leads with the cards it parses.

- [ ] Layout tags and organization — the file has order and nothing else.
- [ ] A conflict guard on the account's layouts, if last-write-wins becomes a nuisance
      (ADR 0027). Show the last-saved time — **done**; then refuse a `PUT` carrying a stale
      `updatedAt`; only then anything resembling a merge.
- [ ] Layout templates and conditional tabs (environment-based).

#### The profile: one file for the whole setup

A profile is **everything that makes this machine look and behave the way you left it, as
code, in one file**: the font, the application's theme, the terminal's theme, and the
layouts `layouts.toml` already holds. One file to version, one file to carry to another
machine, one file to read when something looks wrong. It can be shared as a file, or kept
in a git repository.

The order is fixed, and it is why this waits:

1. Styling: design tokens as CSS custom properties, set in one place (below).
2. A theme is then a set of token values — the application's and the terminal's, which are
   two sets and not one. That is the colour scheme selector, the theme system, community
   themes (TOML), hot-reload and custom fonts from a user directory, in that order.
3. The font joins them: a value, not a component's inline style.
4. Only then does the file grow past layouts.

Which is why none of these is built as a one-off picker: a dropdown that writes to browser
storage is work that has to be undone the day the profile exists.

### 🎨 Styling: one place for it

The CSP is strict on every axis but one, in a browser and, since 0.3.3, in the desktop
window: `style-src` carries
`'unsafe-inline'`, because the app writes inline `style={{}}` in its components. Not a
security fix, which is why it waits: what `'unsafe-inline'` permits is CSS injection, and
`script-src 'self'` with `object-src 'none'` hold the sharp edges.

The 2026-10-28 inventory sorted every site into four kinds; the static ones and the hex
written for a design token are gone, and 0.3.2 gave the user-chosen colours one mechanism
(`SwatchGrid` and `ColourPicker` everywhere, avatars derived from a hash). **31 sites
remain**, all per-element data no stylesheet can hold: runtime geometry (a split's
percentage, a popup's coordinates, a tree depth), a colour the user chose or a label's
colour derived from its text, a context's badge — and `OverflowNav.tsx`'s overflow button,
whose `display` a layout effect drives imperatively, so a class would lose to it.
`e2e/inline-style-inventory-check.mjs` holds the count: a new site needs a class, or a line
here saying why a stylesheet cannot hold it.

A design token passed through an attribute is still an attribute, and `'unsafe-inline'` in
`style-src` covers `<style>` elements and `style` attributes alike — so no refactor of the
sites drops it. What would is splitting the directive: `style-src-elem 'self'` for the
sheets, with `'unsafe-inline'` kept on `style-src-attr` for the attributes. An absent
directive falls back to `style-src`, so the split cannot regress, it can only fail to gain.
`style-src-elem` is baseline 2025 and unverified on WebKitGTK, and xterm.js builds style
elements of its own — so it gets measured in the tls-proxy suite rather than asserted.

- [ ] `style-src-elem 'self'` beside the kept `style-src-attr 'unsafe-inline'` in
      `packages/rite-server/src/lib.rs`, with the tls-proxy suite proving the sheets and
      xterm still load — the only item here that actually tightens anything.
- [ ] `'wasm-unsafe-eval'` checked by hand in WebKitGTK: a sign-in to a server from the
      desktop hashes in WebAssembly, and the desktop bench does not reach that screen.
- [ ] Runtime geometry through a CSS variable on the element rather than a style string —
      worth doing for readability, but it buys nothing on the CSP.

## 🎨 UI/UX

- [ ] Setup wizard — the shell choice and the master password are already in the main
      UI; what is missing is a first-run path offering preferences (theme, font) and an
      import.
- [ ] Error handling improvements, and graceful disconnect handling.

## 🌍 The server's refusals, as codes (Priority: LOW)

`rite-server` answers in English prose and the client shows it as it arrives, so a French
member meets English wherever a server refusal surfaces — a sign-in failure, a rate limit, a
rejected address. The client's own strings are translated; these are not.

Deferred deliberately, not forgotten (the decision and its reasoning: `docs/SERVER.md`, "The
server speaks English, for now"). Doing it properly means a stable error code per refusal
that the client looks up in its locales, which changes the API contract ADR 0008 has clients
negotiate against. Cheap later, expensive to get wrong now, and nobody is reading them yet.

`e2e/server-errors-check.mjs` keeps them consistent in the meantime.

- [ ] A stable code per refusal, carried beside the prose so old clients keep working
- [ ] Locale entries for each, in both languages
- [ ] The client prefers the code and falls back to the prose
- [ ] Reopen trigger: a deployment whose members do not read English, or a refusal that has
      to carry structured data a client should act on rather than display

## 🐛 Stability

- [ ] Memory leak prevention
- [ ] Performance optimization
- [ ] Logging system (non-sensitive data), and encrypted error logs
- [ ] Bandwidth monitoring
- [ ] Compatible rendering, upstream (Priority: LOW). Since 0.3.4 a switch turns off
      WebKitGTK's DMA-BUF renderer for a window that stops repainting on some secondary
      screens. Cause not pinned: WebKit main fixed two buffer-release bugs in December 2026
      (WebKit bugs 336206 and 336013). Retest with the switch off on the next WebKitGTK
      stable; reproduce a blurred overlay with a scrolling panel in MiniBrowser and report
      upstream if it freezes there; if the blur alone triggers it, change the dialog backdrop
      and keep the GPU path.

## 🧱 Toolchain moves, each blocked on something outside this repository (Priority: LOW)

Each is measured. They sit here because something upstream has to move first, not
because anything is unresolved on our side.

- [ ] **TypeScript 6 → 7**, blocked upstream and NOT a scheduling choice. `typescript-eslint`
      8.73 declares `>=4.8.4 <6.1.0`, and on TS 7 eslint does not produce diagnostics — it
      crashes (`typescript-eslint does not support TypeScript 7.0`), so the gate loses its
      lint step entirely rather than reporting findings. Reopen when typescript-eslint widens
      its range. Tracked in #255.
- [ ] **argon2 0.5 → 0.6**, its own PR. `password-hash` 0.6 redesigned the API rather than
      renaming it: `SaltString` has left the root and `hash_password` no longer takes the
      salt as a second argument, so this is a reworking of the password-hashing path
      (ADR 0010's auth hash and the vault's master key) and not a bump. The safety net
      exists and should be read while doing it — `cross_impl_vectors` in
      `packages/crypto/src/vault.rs` pins the derived key in hex, so a changed default
      fails rather than re-keying somebody's vault.

---

## Later

### 🌐 Protocols
- [ ] FTP client, FTPS
- [ ] Telnet (if requested)
- [ ] Mosh (if requested)
- [ ] Serial / UART (if requested)

### 🔄 Sync backends
- [ ] Git backend for sync
- [ ] Age encryption for sync files
- [ ] S3-compatible storage
- [ ] WebDAV support
- [ ] Conflict resolution (manual)

### ⌨️ CLI
- [ ] `rite connect <host>` - Quick connect
- [ ] `rite launch <layout>` - Open a layout
- [ ] `rite sync` - Manual sync trigger
- [ ] `rite theme list/install` - Theme management

### 🏗️ Supply chain and CI
- [ ] **Signed releases and provenance.** `actions/attest-build-provenance` for the
      tarballs and the image, cosign keyless signatures on the image, an SBOM for the
      server as well as the client, and `gh attestation verify` in `INSTALL.md`.
- [ ] **CI as a gate before a release publishes.** `release.yml` does not wait for
      `ci.yml`: either it `needs` ci.yml through `workflow_call`, or a tag ruleset admits
      only tags on a commit whose checks passed.
- [ ] **The toolchain `Containerfile`, fully pinned.** The ubuntu base by digest; go-task's
      version and checksum instead of `install.sh`; Node checked against `SHASUMS256.txt`;
      `cargo install cargo-audit` at a fixed version.
- [ ] **`cargo deny`**: licences, allowed sources, duplicate versions.
- [ ] **trivy as a failing gate**, not a report.
- [ ] **CI on the base-image pull requests.** `base-images.yml` opens them with
      `GITHUB_TOKEN`, and a pull request pushed with that token triggers no workflow
      (#477 has no checks). Push with a GitHub App token, or dispatch `ci.yml` on the branch.

### 🌍 Web and deployment
- [ ] Progressive Web App (PWA)
- [ ] Kubernetes manifests

### Possible features (not committed)
- [ ] Cloud provider integrations (AWS, Azure, DigitalOcean)
- [ ] Built-in REPL for scripting
- [ ] Plugin system
- [ ] Custom scripts library

### Out of scope
- ❌ Proprietary cloud service
- ❌ Mobile apps (Android/iOS)
- ❌ Windows Hello / biometric authentication
- ❌ FIDO2 / hardware security keys
- ❌ Built-in VPN client
