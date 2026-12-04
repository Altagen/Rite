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

**Product Vision:** Modern terminal with advanced features and native SSH/SFTP support (not just an SSH client).

**Current Focus:** Phase 1 MVP — a complete terminal experience with local shell and
SSH. Nothing below waits on an engine any more: pane kinds and the keyboard binding
table are in place, so the SFTP pane and the Agent Manager can be built when their
turn comes rather than after a refactor.

The **Agent Manager** is the next major feature, ahead of Phase 2. Its shape is
settled in ADR 0022: the manager is a view, an agent session is a pane, and agents run
on a machine from the library, never inside the server container. What is left is the
code.

---



## Phase 1: MVP - Complete Terminal Experience
**Goal:** Production-ready terminal with local shell + SSH, core modern features, and solid UX.

### 🎯 Terminal Core (Priority: CRITICAL - New Focus)
  - [x] A new tab starting where the workspace document says — a split already does
        (`/proc/<pid>/cwd` on Linux, the shell's own answer elsewhere); a new tab did not.
        Shipped in 0.2.8 as `newTabCwd`: one absolute path, or nothing — and nothing
        means the standing pane, or the home directory with no pane to follow. Reached
        that shape only after a four-choice first pass the owner cut; the sub-item below
        records why, because the reasoning that produced the four choices reads
        convincing and was wrong.

        - [x] `newTabCwd` in `[terminal]` of the workspace document, beside `copyMode`
              (ADR 0023 addendum). A keyword, or an absolute path. The parser's whitelist
              is strict — `[terminal] takes copyMode or newTabCwd, not <key>` — which is
              what makes adding a key a deliberate edit. 0.2.8: the table turned out to
              be undocumented entirely, `copyMode` included, so `docs/LAYOUTS.md` gained
              it and a check parses the documented example against the parser.
        - [x] **A directory carried end to end.** `inheritCwdFrom` transports a SESSION
              ID, not a path, so the frontend, the HTTP route, the server and
              `create_local_session` all needed the other shape. `LocalStart` in the core
              is that shape: `Wherever`, `Inherit(&SessionId)`, `In(PathBuf)` — an enum
              rather than two `Option`s, because "both at once" is a request nobody had
              decided the meaning of, and as a pair the precedence would have to be agreed
              by every caller.
        - [x] **ONE VALUE, TWO STATES — the shape the owner settled on.** A path and every
              new tab starts there; nothing and a new tab follows the standing pane, or
              opens in the home directory when no pane stands. A split is unchanged: it has
              always followed the pane it divides.

              The first pass shipped four choices — absent, `inherit`, `home`, a folder —
              with `inherit` argued as "a value and not a behaviour change, because people
              disagree about which they want for a tab". The owner read the result and cut
              it: *« soit on met un path et le shell se lance toujours dans le path, soit il
              est grisé et il est hérité de la pane d'avant, et s'il n'y avait pas de pane
              avant bah c'est le home directory »*. Nobody disagrees about following the
              pane they are standing in; the disagreement was invented by offering the
              choice.

              WHAT THAT COST, and it is the point: `inherit` and `home` stopped being values
              the parser takes, the absent key stopped meaning "wherever Rite stands" — a
              shipped behaviour change, and the directory it named was nobody's — and the
              dropdown became one field. `home` survives as a WIRE word only: the client
              asks for the home directory when no pane stands, and the machine that starts
              the shell is the only side that can resolve it.

              A FOCUSED SSH PANE IS NOT A PANE TO FOLLOW. Its directory is on another
              computer, so its id would have the server find no local session and start the
              shell wherever Rite stands — silently. `Workspace.tsx` follows a pane only
              when `connectionId === 'local'`, and the home directory answers otherwise.
        - [x] **A switch in Settings that writes the document**, rather than a second
              place holding the same value — which is why it is offered and `copyMode`
              beside it is only reported: nothing writes that one back. Under Terminals,
              beside which shell starts, because where a new tab starts and which shell it
              starts are one decision about one button.

              A SWITCH AND A GREYED FIELD, the owner's shape: *« une case à cocher (par
              défaut ce que je t'ai dit) et si on la coche => on arrive dans le path
              prédéfini qui est grisé quand la case n'est pas cochée »*. It replaced a bare
              path field whose empty state said what it does only in its hint. The switch
              holds no value of its own — it is whether the key is set — and turning it off
              removes the key. It is `SettingsToggle` and not a native checkbox: WebKitGTK
              draws one here and the browser another, and the same bundle showing two
              different controls is the one thing these two surfaces must never do.

              The web UI gets no row, and that was weighed rather than assumed: the
              container has one directory that matters (`useradd --home-dir /home/rite`,
              with the data volume mounted beneath it) and everything else belongs to root,
              so the field would offer a choice between the default it already has and
              directories the member cannot write. Not a security argument — a member with
              a shell can `cd` anywhere they can read — but a control with one useful
              value. If a project volume is ever mounted there, this switch is the shape to
              add.

              The field is gated on `newTabCwdApplies` — the same function `newTabCwdStart`
              applies a path through, not a second reading of `runsHere`, so a control that
              writes a value this client ignores cannot exist. `shellControls` earned that
              lesson: a switch for something that cannot happen says there is a choice.
        - [x] **NOTHING IS IMPOSED ON THE WEB UI, and nothing is read there.** Settled by
              the owner in 0.2.8, against what this item said twice before: a machine
              reached over SSH from the web UI has its own paths, so a directory the
              instance forced would describe none of them. A browser's own local terminal
              is the instance's shell in the container, where a path a desktop wrote means
              nothing either. So the browser arm of `utils/newTabCwd.ts` names no path, and
              `named_start_dir` in `rite-server` answers `None` for every input in accounts
              mode — the gate is inside the rule rather than beside its call, so a second
              call site cannot be added without it.

              A BROWSER ASKS FOR NOTHING AT ALL, pane or no pane. 0.2.8 briefly extended
              "follow the standing pane" to the web UI as well, reasoning that a pane there
              is one of the instance's own sessions and so nothing foreign; the owner
              refused it — *« dans la webui on n'était même pas censé l'avoir ce paramètre,
              c'est censé être par défaut le shell de base tout le temps, pas hérité »*.
              Every terminal there opens in the image's `WORKDIR /home/rite`. A split
              still follows its pane, in both UIs, because that is the gesture's own
              meaning and not this setting.

              THIS ITEM HAS BEEN WRONG TWICE, which is worth recording. Written during
              0.2.6, it had a desktop client in a server context opening its terminals on
              the server, and concluded the instance should impose the path there too. ADR
              0031 reversed that premise in 0.2.7 — a local terminal is the client's own,
              always — and the item was rewritten to reuse `instanceChoosesShell`, keeping
              the instance's authority over a browser. 0.2.8 dropped the authority itself:
              a forced path is not a safeguard when every machine behind it has different
              paths. What remains is a refusal, which needs no setting.
        - [x] ~~Two instance settings, and their row in the admin console.~~ Dropped with
              the item above: there is nothing for an administrator to decide. The
              refusal is the whole server-side behaviour, and it is unconditional.

        A path that is gone needs no new rule, but not for the reason first written here:
        `CommandBuilder::cwd` on a missing directory does NOT fail the spawn on Linux
        (portable-pty 0.9 returns `Ok` and the child starts in the calling process's
        directory — measured). `spawn_inner` filters on `.is_dir()` anyway, which is
        load-bearing on Windows, where `CreateProcessW` refuses. Either way a bad value
        starts where the shell would have. Never a lost pane.

  Adding a kind is now three steps: extend `LeafPaneNode` in
  `apps/desktop/src/types/pane.ts`, write the kind under
  `apps/desktop/src/panes/kinds/`, and add its line to the registry's record. The
  record is keyed by the union's own discriminant, so forgetting that line is a
  compile error rather than a pane that renders as nothing — and with a second kind
  added and nothing else touched, that missing line is the *only* thing the compiler
  asks for.
- [ ] Command palette: searching more than commands. The palette itself ships
      (Mod+Shift+Space since 0.2.11, every command that has a handler, availability
      answering itself), and these are the
      two sources it does not reach yet
  - [x] Connection search — 0.2.10: a saved machine is found by name, address,
        collection or label once something is typed, after the commands; Enter connects
  - [ ] Command history search
- [ ] **Terminal customization**
  - [x] Font family selection — 0.2.11: `[terminal] fontFamily`, a typed font list, not a picker
  - [x] Font size adjustment — 0.2.10: `[terminal] fontSize`, written by Settings
  - [ ] Color scheme selector — two themes, app and terminal, as token sets (see Layouts)
  - [x] Cursor style configuration — 0.2.10: `[terminal] cursorStyle` and `cursorBlink`

### 🔒 Security Enhancements (Priority: HIGH)
- [ ] **A one-time bootstrap token, as an alternative to the password file.** A headless
      first start needs the plaintext password *once*, because the bootstrap derives the
      admin's vault key from it (ADR 0011) — a hash would make an account whose vault
      cannot exist. So `deploy/compose.bootstrap.yml` — the opt-in override, no longer
      wired into the deployment files — holds a live admin password at rest until someone
      empties it, and the mitigations today are its mode, a warning in the log, and the
      fact that nobody who skips the override has a secret at all. The better shape: the server prints a single-use token on stdout at
      first start, that token authorises exactly one `create the administrator` call, and
      it dies with it — no secret at rest, and the operator chooses the password. It
      changes the bootstrap contract (what a fresh instance accepts, and from whom), so it
      needs an ADR before any code
- [x] **Wipe an SSH password and passphrase from memory after use** — 0.2.11, for the Rust
      side. Two different protections get confused here, so both are written down.
      - **Never logged — done, for both.** `AuthMethod` has a hand-written `Debug`
        (`connection.rs`), written because the derived one printed the password and the
        passphrase.
      - **Zeroized in memory — done.** `MasterKey` is `ZeroizeOnDrop` and the server's held
        vault key is `Zeroizing<[u8; 32]>`, wiped on lock, logout and idle. Since 0.2.11 an
        SSH password, a key passphrase and a carried private key are `SecretString`
        (`Zeroizing<String>`, serialised as the same JSON string), and so is a key file
        read from disk to authenticate. `every_carried_secret_is_wiped_on_drop` stops
        compiling if one goes back to a plain `String`.
      - **What it cannot reach**, and nothing in Rust can: the HTTP body that brought the
        value, the buffers serde passed it through, the `String` copy `russh` takes to
        authenticate, and anything a browser held — a JavaScript string is immutable and
        the garbage collector copies it where it likes.
- [ ] **Throttle logins by address, not only by username** — decided and deferred, see
      ADR 0026. The counter keys on the username, so five failures against one account
      lock it; a single common password tried against a thousand *different* usernames
      meets a fresh counter every time and nothing ever locks. That is password spraying,
      and it is the attack a multi-account server actually meets.
      - [ ] A per-instance **trusted-proxy** setting first (ADR 0020 key, so it renders
            inert in the console when declared in the file). Reading `X-Forwarded-For`
            without it is worse than no counter: an attacker forges a fresh address per
            request and the throttle never fires, or forges a colleague's and locks them
            out
      - [ ] The default trusts nothing and falls back to the socket — which means the
            address counter does **not** cover the recommended reverse-proxy deployment
            until an administrator fills the setting in. Stated here because it is a
            trade-off, not an oversight
      - [ ] Address and name keep separate counters and separate verdicts
      - [ ] Registration and token redemption carry the same gap and move with it
      - Deferred on purpose, not forgotten: a misconfigured address throttle is less safe
        than none, and it adds a security setting an administrator has to understand.
        Shipping that in the days before a release is how the regression reaches a real
        instance — so it waits for a release it opens, not one it closes
- [x] Known-hosts management — Settings → SSH lists what the caller trusts and forgets a
  key (`GET`/`DELETE /api/ssh/host-keys`, per member, ADR 0021 addendum), so a rotated key
  becomes a first contact again. Shipped with the per-member trust; ticked, and given its
  UI test, in 0.2.10. Sorted and filterable since 0.2.11
- [ ] Secure credential storage review

### 🖥️ Terminal Improvements (Priority: HIGH)
- [x] Smart paste — 0.2.10: a multi-line paste asks before it runs, only where the
      program has not turned bracketed paste on; `[terminal] pasteConfirm = false` stops it

### 📦 Connection Management (Priority: MEDIUM)
- [ ] A per-member override for a key PATH, in `deviceStore` (ADR 0028 §3 defers it). The
      record's path is the contract today, which is what makes the guarantee legible — but
      colleagues name their key files differently, so one of them will have to move a file.
      The override weakens nothing (the key is still required); it costs a second place to
      look when a connection fails, which is why it waits for a real complaint
- [ ] Export connections (encrypted backup) — machines, collections, the vocabulary and
      the workspace document: what lives in the vault AS A RECORD. **Not what Rite
      remembers about a conversation.** A machine is imported, so its labels work by
      construction; a conversation is DISCOVERED on a host, so a name keyed to
      `(machine, tool, id)` is a bet on transcripts the import cannot see — and the reader
      has to probe that machine to find the conversations again anyway, which is the work
      the import would have been saving them. Carrying them would buy a machine-id remap,
      an `@local` case that is dead by definition, a partial-import case, and a report
      about rows nobody can check. The screen says it in one line instead: the names and
      labels given to conversations stay on this machine.
      Reopen it when somebody asks for it, and it will be cheap — the enrichments live in
      the vault (ADR 0022 §6), not in a file beside the binary.
      COPYING A VAULT IS NOT EXPORTING, and the difference is deliberate: `vault.db` moved
      to another computer carries its marks, because they are in it. The export is a
      document of what is being brought over, not a copy of the bytes.
      **That difference ships with the feature or the feature is a trap**: a copy carries
      every credential the master password reaches and diverges silently when two people
      open one vault, where an export carries what was chosen. So this item is not done
      until the distinction is in `docs/SECURITY.md` (it is, already), on the screen that
      offers it — Settings, beside the vault's own section — and held by a test. A person
      about to hand a colleague a file needs to be told which gesture they are making.
- [ ] Import connections — an ssh_config import exists; this is about reading back a
      Rite export, which has no object until `Export connections` above exists
- [ ] Advanced search and filter — the label filter and the search over labels ship; this
      is the rest of it (ranges, negation, saved searches)

### 🎨 UI/UX Polish (Priority: MEDIUM)
- [ ] Setup wizard — the shell choice and the master password are already in the main
      UI; what is missing is a first-run path offering preferences and an import
  - [ ] Basic preferences (theme, font)
- [ ] Error handling improvements
- [x] Quick switcher — Ctrl+Tab and Ctrl+Shift+Tab step through the strip and wrap; both
      remappable. The WebUI uses Alt+PageDown and Alt+PageUp, since the browser keeps
      Ctrl+Tab. 0.2.10 walked the tabs most recent first, which read as the wrong direction

### 🎨 Styling: one place for it (Priority: HIGH)

The CSP served to browsers is strict on every axis but one: `style-src` carries
`'unsafe-inline'`, because the app writes inline `style={{}}` across the components. That
directive is the symptom; the cause is that styling has no single home, so a value that
belongs to the design lands in a component instead.

Not a security fix, which is why it waits: what `'unsafe-inline'` permits is
CSS injection, and `script-src 'self'` with `object-src 'none'` hold the sharp edges.

**Inventoried 2026-10-28: 43 sites across 23 components**, and the sort came out as four
groups rather than the two expected. The distinction that matters is not
token-versus-geometry, it is *what could ever live in a stylesheet*:

| | sites | |
|---|---|---|
| Runtime geometry | 14 | a split's percentage, a popup's coordinates, `paddingLeft` from a tree depth, `pointerEvents` during a drag |
| Static CSS, inline for no reason | 13 | `padding: '4px'`, `resize: 'vertical'`, `userSelect: 'none'`, `rotate(90deg)` |
| A colour the user chose | 20 | a collection's, a machine's, a member's avatar, the swatch grids, an agent mark's dot in both arrangements, a label's chip, a label's swatch grid in the field and in the manager |
| A context's badge | 1 | `backgroundImage` from a hash |
| **A design token, written as a hex** | **1** | `LibrarySidebar.tsx:841` |

Only the second group belongs in a stylesheet. The third is the hard one and it is the
one a theme has to coexist with: those values are per-element user data, not design, so
no amount of tokenising moves them — the most that can be done is to give them one
mechanism instead of fourteen hand-written ones.

The fifteenth arrived with the agent manager (ADR 0022 §6): a mark's swatch grid, where
the colour being drawn is the one about to be stored. It is the third group exactly — a
name and a colour a person gave to someone else's conversation — so it is inventoried
rather than argued with, and it takes the shared `MACHINE_SWATCHES` rather than growing a
palette of its own.

The sixteenth and seventeenth are that same stored colour, drawn as a dot beside the name
in each of the manager's two arrangements. The card's left edge is a third reading of a
stored colour — the MACHINE's, from the Library — and it stays out of this count only
because it is written `style={expr}` rather than `style={{…}}`, which the counter does not
see. Said here rather than left as a gap: it is the same kind, and no stylesheet can hold
it either.

The eighteenth is a label's chip, and it is the third group with the argument taken one
step further: that colour is not even *stored*, it is **derived from the label's own text**
(`labelColor`). `urgent` is the same colour on every machine and in every vault with
nothing kept in step, and an exported document carries no palette that could disagree with
itself. A stylesheet cannot hold it for a stronger reason than the others — labels are an
open vocabulary, so there is no finite set of classes to write.

The nineteenth is the swatch grid in a vocabulary editor — the palette offered when
choosing a colour FOR A WORD, drawn in the colour it is about to store. The same site the
fifteenth was, one screen over, and the same reason: the value being drawn is the one about
to be written, so no stylesheet has it until it exists.

The twentieth is the label manager's own swatch row, which is the nineteenth one screen
over: the row being edited draws the palette in the colours it is about to store. Both stay
because the field and the manager are two surfaces — one applies a word, the other declares
it — and neither can read a colour out of a stylesheet that does not have it yet.

The fifth is one site and it is the whole argument for doing this before a theme exists.
A folder's Delete button carries `color: '#f7768e'`, which is `--destructive`
(`348.8 89% 71.6%`) converted to hex, exactly. Nothing marks it as the same value, so the
day the palette changes that one button keeps the old red — a theme would not be broken
by it, it would be *revealed* by it. One drift found in 43 sites is also the honest
measure of the risk: low, and real.

**And the last step as written here was wrong.** A design token passed through an
attribute is still an attribute, and `'unsafe-inline'` in `style-src` covers `<style>`
elements and `style` attributes alike — so no refactor of the 43 sites drops it. What
would is splitting the directive: `style-src-elem 'self'` for the sheets, with
`'unsafe-inline'` kept on `style-src-attr` for the attributes. An absent directive falls
back to `style-src`, so an engine that does not know them enforces exactly what it
enforces today: the split cannot regress, it can only fail to gain. `style-src-attr` is
available everywhere since late 2022; `style-src-elem` is baseline 2025 and unverified on
WebKitGTK. Whether the sheets survive `'self'` is a question about what the bundle injects
at runtime — xterm.js builds style elements of its own — so it gets measured in the
tls-proxy suite rather than asserted.

- [ ] The 13 static sites into classes, and the hex back onto its token: no behaviour
      change, identical output
- [ ] One mechanism for the 14 user-chosen colours instead of fourteen. 0.2.9 did the
      five that offer `MACHINE_SWATCHES` — the machine form, the two folder dialogs, the
      vocabulary manager and a conversation's mark dialog all render `SwatchGrid` now.
      What is left is the collection and avatar sites, which is the palette merge the
      header of `theme/swatches.ts` calls a migration rather than an edit: the two lists
      overlap in one colour, so the other sixteen each need a mapping for what is already
      stored
- [ ] Runtime geometry through a CSS variable on the element rather than a style string —
      worth doing for readability, but it buys nothing on the CSP
- [ ] `style-src-elem 'self'` beside the kept `style-src-attr 'unsafe-inline'` in
      `packages/rite-server/src/lib.rs`, with the tls-proxy suite proving the sheets and
      xterm still load — independent of the three items above, and the only one that
      actually tightens anything

### 🌍 The server's refusals, as codes (Priority: LOW)

`rite-server` answers in English prose and the client shows it as it arrives, so a French
member meets English wherever a server refusal surfaces — a sign-in failure, a rate limit, a
rejected address. The client's own 1200 strings are translated; these twenty-eight are not.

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

### 🐛 Bug Fixes & Stability (Priority: HIGH)
- [ ] Comprehensive error handling
- [ ] Graceful disconnect handling
- [ ] Memory leak prevention
- [ ] Performance optimization
- [ ] Logging system (non-sensitive data)

### 🧱 Toolchain moves, each blocked on something outside this repository (Priority: LOW)

Each is measured. They sit here because something upstream has to move first, not
because anything is unresolved on our side.

- [ ] **TypeScript 6 → 7**, blocked upstream and NOT a scheduling choice. `typescript-eslint`
      8.73 declares `>=4.8.4 <6.1.0`, and on TS 7 eslint does not produce diagnostics — it
      crashes (`typescript-eslint does not support TypeScript 7.0`), so the gate loses its
      lint step entirely rather than reporting findings. 0.2.9 took TypeScript 6.0.3 and
      @types/node 26, which is the half that was ours. Reopen when typescript-eslint widens
      its range. Tracked in #255.
- [ ] **argon2 0.5 → 0.6**, its own PR. `password-hash` 0.6 redesigned the API rather than
      renaming it: `SaltString` has left the root and `hash_password` no longer takes the
      salt as a second argument, so this is a reworking of the password-hashing path
      (ADR 0010's auth hash and the vault's master key) and not a bump. The safety net
      exists and should be read while doing it — `cross_impl_vectors` in
      `packages/crypto/src/vault.rs` pins the derived key in hex, so a changed default
      fails rather than re-keying somebody's vault. Deliberately left out of 0.2.9, which
      took chacha20poly1305 0.11 the same evening.
- [x] **rfd 0.17 → 0.18** — it needed `gtk-sys 0.19`, which `wry 0.57` did not reach;
      0.2.10 took wry 0.58 and tao 0.38 with it, and the three moved together.

---

## 🤖 Agent Manager (in progress — ahead of Phase 2)

**Goal:** Stop hunting for AI coding agents. See the ones that exist, resume one
where it stopped, and start a new one already carrying its context — without
copying a session id out of a file by hand.

Prioritised ahead of Phase 2 deliberately. Integrating TUIs like k9s or lazygit
would add almost nothing: they already run in a pane, there is nothing to build
but an icon. This is something no SSH client does, and it sits directly on what
0.2.3 shipped — dashboard cards, the Board, and client-execute (ADR 0012), which
already runs a command on the *local* machine from either shell.

**This is an AI feature, so the shape gets looked at before it gets built** — argued
over on screen rather than in a pull request, with an ADR after it and code after that.

WHERE IT IS LOOKED AT CHANGED IN 0.2.9. It used to be `design/mock/`, a hand-written
copy of the screens; that folder is deleted, and the preview is the app itself —
`?shell=desktop` for the desktop shell, `?harness=app` for a browser signed into an
instance, both rendering the REAL components against invented answers
(`utils/mockBackend.ts`, `utils/devHarness.ts`). It needs no binary and no server, which
is what the mock was for.

The reason for the change is the two-way rule the mock needed and the preview does not.
A drawing can be ahead of the code or behind it, so "mock first" had to come with "and
the mock is corrected from the code when the code has measured something it had not" —
and the mock still shipped a release showing a git branch the code had refused and six
adapters where seven existed. A preview cannot disagree with the screen it IS.

- [ ] **Seed** a new agent with its context automatically, rather than pasting it — the
      directory is passed; the rest is the management layer below.
- [x] **The vendor's own name for a conversation** (0.2.10) — Claude Code writes an `aiTitle` and
      6 of 8 transcripts here carry one. It is better than falling back to the first
      message, and it is in the LAST 64 KB, so it is a second bounded read per file rather
      than the same pass as the question.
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
      set-ups. This is where a real advantage over running the CLI yourself would sit,
      and it is explicitly *not* in the first version: the basics come first, and what
      "plus" means gets argued once the basics are on screen.
- [ ] Decide what *not* to do — this is adjacent to Rite's purpose, and the risk
      is becoming two half-products instead of one good one

## Phase 2: Advanced SSH & File Transfer
**Goal:** Enhanced SSH features and basic SFTP support.


### 📁 Files: SFTP panes (0.3.0, ADR 0034)

A file browser is a pane kind, `files`: one side — this computer, one machine, or a list
to pick one from — at one path. "Files" in the toolbar opens two panes, each picking its
source in place from its header, so two machines face to face are two picks; "Files" on a
machine opens that machine on the right. SFTP runs where SSH runs: from the client, through the same
authenticated connection a terminal uses (keys, agent, jump hosts, host-key trust).
*Pane or menu* is the rule that placed it: a view that belongs to a machine is a menu; a
surface with a context of its own is a pane.

Shipped on the branch:
- [x] SFTP sessions on a saved machine (`/api/sftp/*`), served by the client on the desktop
- [x] List, streamed download and upload (temporary name, renamed into place: a failure
      leaves no partial file), new folder, rename, delete (recursive, never `/` or home)
- [x] This computer's files (`/api/files/local/list`), desktop only — an instance with
      accounts refuses it
- [x] Copies between any two sides: local → machine, machine → local, machine → machine
      relayed by the client
- [x] The pane: breadcrumb, parent, refresh, hidden files, new folder, rename, delete,
      "Send to" another files pane, a fixed action bar, the last transfer's status
- [x] Drag a file between panes, onto the directory shown or a folder row
- [x] Files picked or dropped in a browser go to a machine's pane; a browser download
- [x] "Files" on a machine row and on its dashboard
- [x] The first pane without a terminal session: broadcast, tab plans and splits no longer
      assume every pane holds one
- [x] Measured in WebKitGTK on the desktop bench (`RITE_BENCH_NET=host sh e2e/desktop-bench/run.sh files`):
      a vault, a machine, the pair opened, a drag with the real pointer, "Send to"

Left for 0.3.0:
- [x] Host-key prompt: an unknown host shows the modal and the pane retries on its own;
      the terminal no longer retries a connection the prompt was not about
- [x] A machine with no stored secret asks for it (`askSecret`) when the pane opens
- [x] Browser on a shared instance (and the desktop in a remote context): the record is
      decrypted by the client and opened through `/api/sftp/open-quick`, Quick SSH's gate
- [x] Files and folders dropped from a file manager onto the desktop window: the shell
      takes the native drop and hands the page the paths, copied as transfers into the
      folder under the pointer (bench scenario `osdrop`)
- [x] Directories: a recursive copy between any two sides
- [x] The archive path for a folder of many files: one `.tar.gz` stream, packed where it is
      and unpacked where it goes (`tar` over the session's own SSH connection, or the `tar`
      crate on this computer), staged in a hidden folder and renamed into place; chosen from
      200 files when a machine with `tar` and `gzip` is involved, or asked with `archive`
- [x] Transfers in the background (`/api/transfers`): progress in bytes and files, cancel
      (no partial file left), several at once, a panel that follows them; on a taken name
      replace / keep both / skip, asked once in the pane
- [x] Writing on this computer from its pane (new folder, rename, delete)
- [x] This computer's disk served by the desktop alone (`local_disk`, set by the shell): a
      server on its own — a container above all — refuses it, with or without accounts
- [x] The Files view: a toolbar button, a source picker in each pane's header (search,
      collections, this computer on the desktop), an empty pane listing the machines
- [x] A file manager's actions: Ctrl / Shift selection, a right-click menu, sortable
      columns, a filter, back / forward / up, a path typed in, new file, permissions
      (chmod), copy path, "Copy to" the pane across, the keyboard (Enter, Backspace,
      Delete, F2, Ctrl+A, Ctrl+F, F5, Alt+arrows)
- [x] Move as well as copy: a rename on one machine (this computer twice, or one machine
      through two panes); between two, a copy, then the original deleted once the whole copy
      has landed — a cancel or a failure keeps it. From the bar, the menu, or a drag with
      Shift (WebKitGTK reports no shiftKey: GTK narrows `effectAllowed` to `move` instead)
- [x] A drop accepted on dragenter: WebKit fires dragover only while the pointer stays on
      one element (bench: a drop across a full folder)
- [x] A browser download by one-time ticket (`/download-ticket`, then `/fetch`): the
      browser writes the file to disk itself, the server relays it in chunks; the ticket is
      good once, for 30 s, for one file, and the token never enters a URL
- [x] `kind = "files"` in `[[layout.pane]]`, with `machine` and an absolute `path`;
      duplicating a tab keeps its files panes; "Open the files view" in the palette
- [x] A machine declared SFTP opens the files view rather than a terminal, after its hook
- [x] A tab's icon follows what its panes are
- [x] Deleting a non-empty folder without "recursive" answers 409, not a server error
- [x] User documentation (`docs/FILES.md`; `kind` and `path` in `docs/LAYOUTS.md`)

After 0.3.0:
- [ ] Automation: scheduled actions on a batch of machines, built on snippets and split
      presets
- [ ] Rename split presets ("Préréglages") to what they do — opening a pane that runs a
      command ("Lanceurs"?), with the `preset =` key of layouts migrated
- [ ] SCP as a fallback for a server without `sftp-server`
- [ ] Edit a remote file from the files view (right-click "Edit", without downloading it
      first): an editor pane kind beside terminal, agent and files — CodeMirror 6, syntax by
      extension, search, saved over SFTP (temporary name, renamed into place), refusing to
      overwrite a file that changed on the machine since it was opened
- [ ] A cap on concurrent transfers per member of an instance, so one member cannot tie
      up the server's bandwidth or its sessions
- [ ] Dragging a file out of Rite onto the operating system (WebKitGTK has no reliable way)

### 🔄 Sync & Backup (Priority: MEDIUM)
- [ ] Export vault (JSON + encrypted)
- [ ] Import vault
- [ ] Recovery key generation (QR code + text)
- [ ] Backup reminder system

### 📊 Monitoring & Logs (Priority: LOW)
- [ ] Connection history — **half done**: `lastUsedAt` is tracked and shown, but
      nothing keeps a list of past sessions
- [ ] Session duration tracking
- [ ] Bandwidth monitoring
- [ ] Error logs (encrypted)

---

## Phase 3: Productivity & Advanced Features
**Goal:** Power-user features and enhanced workflows.

### 📑 Layouts (was: Profiles / Termconfs) (Priority: HIGH)

Shipped in 0.2.4 as a DOCUMENT rather than as a profile manager: presets and layouts
live together in `~/.config/rite/layouts.toml`, or in a copy sealed on a server account
(ADR 0027), and Settings leads with the cards it parses. The rename is not cosmetic —
"profile" implied a record the app owns and a UI to manage it, and what shipped is
configuration you own and can version, which is why import/export and creation have no
separate work left.

- [ ] Layout launcher shortcut — there is a Layouts button and a menu, no `Mod+P`
- [ ] Layout tags and organization — the file has order and nothing else
- [ ] Save the current arrangement AS a layout — the file is written by hand or by the
      editor in Settings; nothing captures what is on screen into it

- [ ] A conflict guard on the account's layouts, if last-write-wins becomes a nuisance
      (ADR 0027). The cheap parades in order of cost: show the last-saved time in the
      editor — **done**, it comes back with the blob; then refuse a `PUT` carrying a stale
      `updatedAt`; only then anything resembling a merge

#### The profile, later: one file for the whole setup

A profile is not a layout with extras. It is **everything that makes this machine
look and behave the way you left it, as code, in one file**: the font, the
application's theme, the terminal's theme, and the layouts and presets that
`layouts.toml` already holds. One file to version, one file to carry to another
machine, one file to read when something looks wrong.

`layouts.toml` is the first stone and it is laid (ADR 0023). What is missing is not
file format but the thing underneath: **the appearance has to be drivable by
configuration before a file can drive it**, and today it is not — the CSS lives
across the components (see Styling above). A profile written now could set a layout
and lie about everything else.

So the order is fixed, and it is the reason this waits:

1. Styling: design tokens as CSS custom properties, set in one place (above)
2. A theme is then a set of token values — the application's and the terminal's,
   which are two sets and not one
3. The font joins them: a value, not a component's inline style
4. Only then does the file grow past layouts, and the three items in Terminal Core
   below — font family, colour scheme, cursor style — stop being three settings
   screens and become what the file says

Which is why those three are deliberately NOT built as one-off pickers. A font
dropdown that writes to browser storage is work that has to be undone the day the
profile exists, and it would teach the wrong shape in the meantime.

### ⚡ Terminal Enhancements (Priority: MEDIUM)
  - [ ] Variables in snippets (${VAR})
  - [ ] Quick insert palette
  - [ ] Per-host snippets
- [ ] Session recording
  - [ ] Record terminal session to file
  - [ ] Playback with timing
  - [ ] Export as asciicast format
- [ ] Advanced terminal features
  - [ ] Scrollback buffer search with regex
  - [ ] Semantic shell integration (prompts, commands)
  - [ ] Command history persistence

### 📂 Files: beyond transfers (Priority: MEDIUM)
- [ ] File permissions editor (chmod)
- [ ] Integrated file editor
- [ ] File diff viewer
- [ ] Synchronized browsing

### 🎨 Themes & Customization (Priority: LOW)
- [ ] Theme system architecture
- [ ] Community theme support (TOML format)
- [ ] Theme hot-reload
- [ ] Custom fonts from user directory
- [ ] Theme gallery/marketplace UI

### 🔄 Sync Backends (Priority: LOW)
- [ ] Git backend for sync
- [ ] Age encryption for sync files
- [ ] S3-compatible storage
- [ ] WebDAV support
- [ ] Conflict resolution (manual)

---

## Phase 4: Extended Protocol Support
**Goal:** Support for additional protocols and advanced use cases.

### 🌐 Additional Protocols (Priority: LOW)
- [ ] FTP client
- [ ] FTPS support
- [ ] SCP support
- [ ] Telnet (if requested)
- [ ] Mosh (if requested)
- [ ] Serial / UART (if requested)

### 🚀 Advanced Profiles (Priority: LOW)
- [ ] Profile templates
- [ ] Variables in profiles
- [ ] Conditional tabs (environment-based)
- [ ] Pre/post-connect hooks
- [ ] Workspace mode (auto-save/restore session)

### 👥 Collaboration (Priority: LOW)
- [ ] Shared profiles (team export/import)
- [ ] Profile repositories (Git-based)
- [ ] Team snippet sharing

### 🎯 Power User Features (Priority: LOW)
- [ ] Terminal search history
- [ ] Command history sync across devices
- [ ] Custom scripts library
- [ ] Per-host environment variables

---

## Phase 5: Web Version (Long-term)
**Goal:** Browser-based access to RITE.


### 💻 Web Frontend
- [ ] Progressive Web App (PWA)


### 📦 Deployment
- [ ] Kubernetes manifests

---

## CLI Features

### Phase 1-2
- [ ] `rite config` - Print the data directory. Printing, not opening: `xdg-open` is not
      guaranteed to be installed, and a default that assumes a tool is not a default

### Phase 3+
- [ ] `rite launch <profile>` - Launch a profile
- [ ] `rite profile list` - List profiles
- [ ] `rite profile export/import` - Manage profiles
- [ ] `rite connect <host>` - Quick connect
- [ ] `rite sync` - Manual sync trigger
- [ ] `rite theme list/install` - Theme management

---

## Future Considerations

### Possible Features (Not Committed)
- [ ] Cloud provider integrations (AWS, Azure, DigitalOcean)
- [ ] Terminal multiplexing (tmux/screen integration)
- [ ] Built-in REPL for scripting
- [ ] Plugin system
- [ ] Terminal ligatures support
- [ ] GPU-accelerated rendering
- [ ] Detach panes to floating windows (multi-window support)
- [ ] Terminal zoom mode (focus one pane fullscreen temporarily)
- [ ] Pane synchronization by selection — the mode ships scoped to a tab's panes, as
      tmux's `synchronize-panes` is; choosing arbitrary panes across tabs is the rest
- [x] Pane focus navigation — 0.2.11: Ctrl+Alt+arrows (Cmd+Option on a Mac) move the
      keyboard to the pane on that side, by geometry, no wrap; remappable
- [ ] Pane history/undo (restore closed panes)
- [ ] Tab groups/workspaces (organize tabs into projects)
- [ ] Session restore on app restart (persist all tabs and panes)
- [ ] Terminal bell notifications (visual + system notifications)
- [ ] Custom tab icons and colors (visual organization)
- [ ] Pane title bars (show pwd, connection name, or custom label)
- [ ] Drag tabs between windows (when multi-window is implemented)
- [ ] Terminal screenshot/export (capture pane or full tab as image)
- [ ] Activity indicators (show which panes have new output)
- [ ] Configurable pane borders (thickness, color, style)
- [ ] Quick pane swap (swap positions of two panes)

### Out of Scope
- ❌ Proprietary cloud service
- ❌ Mobile apps (Android/iOS)
- ❌ Windows Hello / biometric authentication
- ❌ FIDO2 / hardware security keys
- ❌ Built-in VPN client

---

## Notes

- **Current priority:** Phase 1 MVP - Transition from "SSH client" to "modern terminal with SSH support"
- **New product direction:** RITE is now a full-featured terminal (local shell + SSH), not just an SSH client
- **Master password consideration:** Current unlock-per-launch may need rethinking for daily terminal usage (deferred to post-MVP)
- Security features are prioritized across all phases
- Features may be reordered based on user feedback and technical dependencies
- Phase numbers are organizational, not strict timelines
- Web version (Phase 5) is a long-term goal, not blocking MVP release

## Phase 1 MVP Priority Order (Updated)

**Critical path for usable terminal**, with what is done taken out of it — the local
terminal, split panes and the ssh_config import have all shipped:

1. **Font/theme customization** — as profile values, not as pickers; see Layouts
2. **Export/backup** (security)
3. **Polish & stability** (error handling, notifications)
