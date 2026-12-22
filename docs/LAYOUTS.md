# The workspace

Two things describe how a setup works: the commands your split menu offers, and what
opens when you sit down. They live in one document — a file on your machine, or a
sealed copy on your server account.

```toml
# ~/.config/rite/layouts.toml

[[preset]]
name = "Logs"
command = "journalctl -fu app"

[[layout]]
name = "Morning"
startup = true

  [[layout.pane]]
  command = ""                        # the first pane is the whole tab

  [[layout.pane]]
  machine = "web-01"                  # a machine from your library, by name
  preset = "Logs"                     # or command = "…" — one or the other
  split = "right"                     # of the previous pane
  size = "40%"                        # this pane's share of what it cuts
```

Presets are in the chevron beside a pane's divider, and in **Settings ▸ Split
presets**. Layouts are on the **Layouts** button beside the tabs — which also appears
in the middle of an empty workspace, since a layout opens its own tabs — in **Settings
▸ Layouts**, or they open themselves at startup.

The palette (`Ctrl+Shift+Space`) opens them too: type `layout` or a layout's name. **Launch
a layout** narrows the palette to the layouts; it ships without a chord, and **Settings ▸
Keyboard** can give it one.

**Settings ▸ Layouts** leads with a card per layout: what it opens, in which tab, on
which machine, resolved against the library you actually have. Editing the file is the
button underneath.

## Why a document and not a setting

A **preset** is a reflex: the pane you are in, divided, running one command. A
**layout** is the morning: several terminals, on several machines, arranged. They are
two features, with two buttons — but they are the same kind of fact: configuration,
worth keeping next to the rest of your setup. On your own disk nothing in them is a
secret — `~/.ssh/config` has been plaintext forever. On a server they are sealed,
because there the same names would be readable by someone else.

Both dialogs show you the file and save it back; so does your own editor. The edits
made with the mouse splice one thing and leave the rest as typed: the preset dialog
rewrites only the `[[preset]]` blocks, and the startup switch rewrites only that one
key. Your layouts, your comments and your blank lines survive either.

Saving from the **file editor** is the exception, and the only one: it stores the whole
textarea, so press **↻ Reload** before editing if the file may have changed under it.

## Two supports

| Support | Where | Who it belongs to |
| --- | --- | --- |
| a file | this machine's filesystem | the machine |
| a sealed copy | your server account | the account |

The account's copy is encrypted in your browser or client, under your own key, and sent
as a blob (`/api/user/layouts`). The server stores it and cannot read it, so the machine
names in it are no more exposed than the connections already are. It is **personal**:
there are no team layouts and no instance-wide default.

A browser has no filesystem, so in the web UI it is the account's copy or nothing. A
local vault has no account, so there it is the file, always. A desktop window signed in
to a server has both, and chooses — see below.

Switching away does not delete the other copy. Switching back finds it unchanged.

### Three switches

1. **The instance** decides whether the feature exists, and where: `layouts_policy` in
   [SERVER.md](SERVER.md), two booleans, `webui` and `clients`. Both false is off.
2. **You** decide whether to use it, in **Settings ▸ Layouts**. Your own switch, no
   admin involved.
3. **This computer** decides which support, in the same place — a desktop window on a
   server only. It is a device preference, so choosing "a file" on the laptop leaves the
   desktop alone.

With everything open the source is **the account's copy**, so two computers agree with
nothing configured. A desktop user who already keeps a `layouts.toml` and then signs in
to a server does not see that file until they flip switch 3, once, on that computer.

### One copy per account

The account's copy is one row. Two computers signed in and both saving means the second
save overwrites the first, with no merge and no warning — edit on the desktop in the
morning and on the laptop in the afternoon, and the morning's work is gone. Two clients
are not expected to edit one account at the same time; **Settings ▸ Layouts** shows when
the copy was last saved. ADR 0027 has the reasoning.

### At startup, in a browser

A layout marked `startup` opens when Rite starts. In the web UI that means once per
browser session: a new tab or a relaunch honours it, pressing F5 does not.

## Where the file is

On the account there is no path: it is a row, not a file, and only Rite can open it.


| Platform | Path |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/rite/layouts.toml`, else `~/.config/rite/layouts.toml` |
| macOS | `~/Library/Application Support/rite/layouts.toml` |
| Windows | `%APPDATA%\rite\layouts.toml` |

`RITE_LAYOUTS_FILE` overrides the path entirely, so the file can live in a dotfiles
repository or beside a project.

## A preset

| Key | Type | Meaning |
| --- | --- | --- |
| `name` | string, **required** | What the chevron shows. |
| `command` | string | What it runs in the new pane. Empty is a plain shell. |

A file that declares **nothing at all** gets the two shipped presets, `Load` (`top`)
and `Disk` (`df -h`) — both work on a machine with nothing installed on it. A file
that declares a layout and no preset is a decision, and it is honoured: your chevron
offers the plain split and your snippets.

## A layout

| Key | Type | Meaning |
| --- | --- | --- |
| `name` | string, **required** | What the menu shows, and the tab's name. |
| `startup` | boolean | `true` opens this layout when Rite starts. Several layouts may set it; each opens its own tabs. The **at startup** switch on the card in Settings ▸ Layouts writes this key for you. |

A layout opens **its own tabs**. It does not divide whatever happens to be on screen,
which is what lets a file with eight panes produce exactly eight panes.

## A pane

| Key | Type | Meaning |
| --- | --- | --- |
| `kind` | `terminal` · `files` | What the pane is. `files` opens a [file browser](FILES.md) instead of a shell. Defaults to `terminal`. |
| `machine` | string | A machine from your library, **by the name you gave it** — not its address. Omit it for this computer. |
| `command` | string | Typed into the pane once it is open. Omit it, or leave it empty, for a plain shell. Not for a files pane. |
| `path` | absolute path | Where a files pane opens, on its side. Defaults to the home folder. Only for a files pane. |
| `preset` | string | Run a `[[preset]]`'s command instead of repeating it. Not together with `command`. |
| `name` | string | A label for the pane's header, and the name `of` points at. |
| `split` | `right` · `down` · `left` · `up` | Which way this pane is cut out of the area. |
| `of` | string | The pane this one is cut out of, by `name`. Defaults to the previous pane. |
| `size` | percent string | This pane's share of the area being cut, `"10%"` to `"90%"`. Defaults to half. |
| `tab` | string | The tab this pane belongs to. The first mention creates it; the following panes stay in it until another `tab` appears. |

A files pane next to a terminal on the same machine:

```toml
[[layout]]
name = "web-01 logs"

  [[layout.pane]]
  kind = "files"
  machine = "web-01"
  path = "/var/log/nginx"

  [[layout.pane]]
  machine = "web-01"
  command = "tail -f /var/log/nginx/error.log"
  split = "right"
```

A files pane without `machine` shows this computer on the desktop; in a browser, which has
no local side, it opens waiting for a source. Duplicating a tab keeps its files panes.

A `machine` is resolved against the library of the vault or server you are in. It
needs that vault **open**: your machines are encrypted, and a locked vault has no
names to match against.

## Saving what is on screen

**Save the arrangement as a layout** — in the palette and at the foot of the Layouts menu —
writes the current tab, or every tab, into the document as one more layout, after
everything already there. It goes where the editor saves: the file on this computer, or
the account's sealed copy, whichever this computer reads.

What is written:

- every cut, as `split` and `size` (whole percentages), and `of` where a pane is cut out
  of one other than the previous. A pane `of` points at gets a `name`: its header, else
  its machine, else `shell` or `files`, numbered if two would collide. Relaunched, that
  name is its header;
- each machine by its library name, and a header a layout had given it as `name`;
- with several tabs, a `tab` per tab; one tab opens under the layout's name.

Not written: what a pane typed or ran, its scrollback, or its directory. A **Quick SSH**
pane is not in the library, so it is saved as a plain shell on this computer, and the
dialog says so. A files pane still waiting for its source opens at home. A document that
does not parse is not written to: fix it first.

## Arranging the panes

**Say nothing and you get a grid.** A tab whose panes declare no `split` tiles into a
balanced grid, filled left to right then top to bottom — four panes make a 2×2.

**Say where, and the file is followed.** As soon as one pane declares `split`, each
pane is cut out of the previous one, or out of the pane `of` names.

Two rules make the result match what you pictured:

- **`size` is a share of the area being cut, not of the window.** `"50%"` inside a
  column that is itself half the window is a quarter of the screen. Outside 10–90 %
  the file is refused with its line number, because the screen could not honour it.
- **Big cuts first.** A pane is cut out of another *pane*, never out of a group, so a
  column is placed before it is subdivided. That is also the order you would do it in
  with the mouse.

Eight panes, arranged:

```
┌───────────────┬───────────────┐
│ 1  web-01     │ 5  db-01      │
├───────┬───────┼───────────────┤
│ 2 w-02│ 3 w-03│ 6  top        │
├───────┴───────┼───────┬───────┤
│ 4  uptime     │ 7 df  │ 8 free│
└───────────────┴───────┴───────┘
```

```toml
[[layout]]
name = "Warroom"

  [[layout.pane]]            # 1 — the whole tab
  name = "l1"
  machine = "web-01"
  preset = "Logs"

  [[layout.pane]]            # 5 — the big cut: left | right
  name = "r1"
  split = "right"
  of = "l1"
  size = "50%"
  machine = "db-01"
  command = "psql"

  [[layout.pane]]            # 2 — the left column, under the first pane
  name = "l2"
  split = "down"
  of = "l1"
  size = "67%"
  machine = "web-02"
  preset = "Logs"

  [[layout.pane]]            # 4 — its own bottom row, before anything narrows it
  name = "l3"
  split = "down"
  of = "l2"
  command = "uptime"

  [[layout.pane]]            # 3 — and now the middle row, in two
  split = "right"
  of = "l2"
  machine = "web-03"
  preset = "Logs"

  [[layout.pane]]            # 6 — the right column, same way down
  name = "r2"
  split = "down"
  of = "r1"
  size = "67%"
  machine = "db-01"
  command = "top"

  [[layout.pane]]            # 7 — its bottom row
  name = "r3"
  split = "down"
  of = "r2"
  command = "df -h"

  [[layout.pane]]            # 8 — which splits in two
  split = "right"
  of = "r3"
  command = "free -h"
```

Note the order: `uptime` (4) is placed **before** `web-03` (3) narrows the row above
it. Written the other way round, it would be cut out of the half-row rather than out
of the column — the arrangement the file asks for, not the one it pictures.

### How many panes fit

Rite imposes no limit: no maximum, no depth bound. Your screen does. A terminal is
comfortable from about 80 columns by 24 lines, which in shares of the window is:

| Window | A pane needs | Fits at 80×24 |
| --- | --- | --- |
| 1920×1080 | 35 % wide, 43 % tall | 2 × 2 → 4 panes |
| 2560×1440 | 26 % / 31 % | 3 × 3 → 9 panes |
| 3440×1440 | 20 % / 31 % | 5 × 3 → 15 panes |

Eight panes on a 1080p screen work, but something gives: `"25%"` wide by `"50%"` tall
is 57 columns by 27 lines (good for `htop`), while 50 % by 25 % is 114 by 14 (good for
a `tail -f`). Beyond that, the costs are the scrollback each pane keeps and, on one
host, the SSH handshakes — each pane is its own session, and OpenSSH ships with
`MaxSessions 10`. Use `tab` for the rest: panes for what you watch side by side, tabs
for changing context.

## The terminal table

One table, not a list, for what this machine does rather than how it is arranged.

```toml
[terminal]
copyMode = "select"                   # how copy and paste behave
newTabCwd = "/srv/work"               # where a new tab starts
fontSize = "15"                       # the terminal's font size, in pixels
fontFamily = "Iosevka Term, Hack"     # fonts tried before the shipped ones
cursorStyle = "bar"                   # block, bar or underline
cursorBlink = false                   # a still cursor
pasteConfirm = false                  # never ask before a multi-line paste
```

`fontSize` is a whole number from 8 to 32, quoted like every value here; `fontFamily` is
font names separated by commas — letters, digits, spaces, dots, hyphens, underscores, up to
120 characters — tried in order before JetBrains Mono, so a font this machine lacks falls
through to a monospace one; `cursorStyle` is
one of `block`, `bar`, `underline`. `cursorBlink` and `pasteConfirm` are bare `true` or
`false`. Absent, each is the shipped default: 14 pixels, a blinking block, and a question
before a multi-line paste. Settings writes every one of them — the font and the cursor under
Appearance, the paste under Clipboard — and putting one back to its default removes the
key.

**What `pasteConfirm` asks about.** Lines pasted into a program that reads them one by one
run as they land, the last one included when it ends in a newline. A program that turned
bracketed paste on — fish, bash 5.1 and later, zsh, editors, Claude Code — receives the
paste as one block and decides for itself, so nothing is asked there. What is left is an
older shell on a remote machine, `cat`, a REPL: the cases where a paste is a command.

`copyMode` is one of `chord`, `select`, `selectRightPaste`, `rightCopyPaste`, `ctrlC`. Absent means the
shipped default.

`newTabCwd` is an absolute path, or absent. One value and two states:

| value | a new tab starts |
| --- | --- |
| absent | where the standing pane is — or in the home directory, with no pane to follow |
| `/srv/work` | there, every time |

**A split always follows its pane**, whatever this says. It is a division of the pane it
came from, so "leave me where I was" is unambiguous there; this key is about the tab
button, and about nothing else. A duplicated tab and a layout's panes are unaffected too —
a declared workspace says what it wants, and a standing preference is not it.

**Why an absolute path and nothing else.** The file is read on one machine and the shell
can start on another, so `work` would mean two different places. It is refused with its
line number rather than taken for a directory and failing when the pane opens, with
nothing to say why. A `~` is refused for the same reason: it is the shell's own expansion
and nothing can `chdir` to it.

A directory that is not there is not an error: the shell starts where it would have. A tab
is worth more than the directory it opened in.

**Settings holds the switch, and writes it here.** On the desktop, under Terminals,
beside which shell starts: a switch for the two states, and a path field under it that is
greyed while the switch is off. Turning it off removes the key. There is no second place
holding the value, so neither can win on which was touched last.

`copyMode` works the same way, under Clipboard, and used to be the exception: it was
reported and not offered, on the argument that a control would be a second place to set
one value. Two keys in one file behaving differently was the real trap. **This document is
not an editing surface** — it is what an export carries between machines, and the binary
owns it. Choosing the shipped convention removes the key rather than writing
`copyMode = "chord"`, because a file that pins today's default would keep pinning it after
the default moved.

The web UI has no row at all, which is the same decision as the paragraph below.

**On a server the path is not read, and none is imposed.** The desktop runs its terminals
on your own machine, whatever context is active (ADR 0031), so the directory is yours and
the field is yours. A browser's local terminal is the instance's shell in the instance's
container: a path named by a client would be a client choosing where a shared server
spawns a shell, so the web UI names none and the server refuses one anyway. Nothing is
imposed there either — a machine reached over SSH from the web UI has its own paths, which
this document never described. A new tab in a browser opens where the image starts a
shell, `/home/rite`, every time: the base shell directory, not the standing pane's. That
is the image's business and `docs/SERVER.md`. A split in a browser does follow its pane,
because that is the gesture's own meaning and not this key.

## Pre-connect hooks

A machine's pre-connect hook (**the connection's own setting** — VPN up, SSO refresh)
runs before a layout opens that machine, exactly as it does when you click the
machine. It runs **once per machine per layout**, however many panes name it, and if
it fails or you cancel it those panes open as plain shells saying so.

There is no `preconnect` key in this file: the hook belongs to the machine, and a
second place to declare it would eventually disagree with the first.

## When the file asks for something you don't have

The file is not a contract Rite can enforce. Machines get renamed, a vault stays
locked, the file arrives from another computer. So a pane that cannot be opened as
written is **not an error that cancels the layout**:

- **The machine isn't in your library** — the pane opens as a plain shell and says so
  in the pane, naming what it looked for.
- **The vault is locked** — same: a plain shell, with a note that the machine needed
  an open vault.
- **The machine refuses the connection** — the pane opens as a plain shell carrying
  the reason, so the arrangement survives one unreachable host.

You get your workspace, minus what could not be found, and you can see what was
missing. Fix the name, press **↻ Reload**, open the layout again.

## When the file doesn't parse

Nothing new loads, and what is already loaded keeps working. **Settings ▸ Layouts**
and the Layouts button both say the file has an error, with the line number and what
was wrong with it. Half a file would be worse than none: you would not know which
half you got.

```
⚠ Not loaded. Line 5: a value is a quoted string or true/false, not web-01
```

Only `[[preset]]`, `[[layout]]` and `[[layout.pane]]` tables exist, and a value is
either a quoted string or `true`/`false`. Anything else is refused with its line —
including a `split` that is not one of the four words, a `size` outside 10–90 %, an
`of` that names no pane placed before it, and two panes of one layout sharing a name.

## Pane actions

Every pane's header carries its actions. The palette (`Ctrl+Shift+Space`) runs them by
name, `Ctrl+Shift+?` lists every chord, and **Settings ▸ Keyboard** changes any of them.
On a Mac, `Ctrl` reads `Cmd`.

The palette also types a snippet into the focused pane, as the library's **Run** does: type
`snippet` or its name. With no pane focused, snippets are not listed.

| Action | Chord | What it does |
| --- | --- | --- |
| Split | `Ctrl+Shift+H` · `Ctrl+Shift+D` | A plain terminal beside or below, in the same directory. |
| Close | `Ctrl+Shift+W` | Closes the focused pane. |
| Focus | `Ctrl+Alt+←↑→↓` | Moves the keyboard to the pane on that side. |
| Zoom | `Ctrl+Shift+Enter` | The focused pane fills its tab; again, the layout comes back. |
| Detach | header button | Moves the pane to a tab of its own. |
| Move | drag the grip to an edge | Cuts the target pane in two and lands there. |
| Swap | drag the grip to a pane's centre | The two panes trade places. |
| Swap with a neighbour | palette, no default chord | The focused pane trades places with the one on that side. |
| Reopen | `Ctrl+Shift+T` | The last closed pane or tab, again. |

**Zoom** hides the other panes without closing them: their sessions keep running and
come back unchanged. The tab shows **Zoomed** while it lasts; a click on it restores the
layout. Moving the focus to another pane, splitting, or closing the zoomed pane also
restores it.

**Swap** and **move** keep every session as it is: the panes change places, nothing
reconnects, and the keyboard stays with the pane it was in.

**Reopen** brings back the last closed pane, then the one before, up to twenty per
window. A pane goes back where it was if its tab is still open, else into a tab of its
own; a closed tab comes back with its arrangement. It is a **new session** on the same
target: an SSH pane reconnects to the same machine, a local shell starts where a new
shell does (the directory went with the old one), an agent pane resumes its
conversation, a files pane opens on the same side.
Scrollback, running commands and a preset's command do not come back. A Quick SSH pane
is not kept. In a browser, `Ctrl+Shift+T` belongs to the browser: the palette has the
command, and **Settings ▸ Keyboard** can give it a chord.

## Related

- **Settings ▸ Toolbar** — whether the Layouts button is shown at all.
- ADR 0023 — why presets and layouts are one file on your machine, and why a shared
  server has neither.
- ADR 0020 — why configuration that people keep and copy is TOML in this project.
