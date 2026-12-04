# Files

Browse this computer and your machines side by side, and move files between them. The
files view is made of panes, like terminals: each pane shows one source, and a tab can
hold as many as you split it into.

Files travel over SFTP, through the same connection a terminal uses: the same keys, agent,
jump hosts and host-key checks. Nothing is installed on the machine.

## Opening it

| From | Opens |
| --- | --- |
| **Files** in the toolbar | This computer on the left, a list of machines on the right |
| The folder icon on a machine's row, or **Files** on its dashboard | This computer on the left, that machine on the right |
| A machine whose protocol is **SFTP** | The same, instead of a terminal |
| The palette: *Open the files view* | Like the toolbar button |
| A layout with `kind = "files"` | The panes the file describes — see [Layouts](LAYOUTS.md#a-pane) |

In a browser there is no "this computer": both panes pick a machine.

## Sources

The button at the top left of a pane names what it shows. Click it to show something else
in the same pane: this computer, or any machine of the vault, with a search. A pane with
nothing chosen yet lists the machines; one click opens one.

The two buttons before the ✕ split the pane, to the right or below. The new pane picks its
own source, so one tab can show this computer on one side and four machines on the other.

## Acting on files

Click to select; **Ctrl**-click adds or removes one, **Shift**-click selects a range. What
can be done shows in the bar above the list, in the right-click menu, and on the keyboard:

| Key | Does |
| --- | --- |
| Enter | Open the selected folder |
| Backspace | Go to the parent folder |
| Alt+← / Alt+→ | Back / forward |
| Delete | Delete the selection (asks first) |
| F2 | Rename |
| Ctrl+A | Select all |
| Ctrl+F | Filter this folder |
| F5 | Refresh |
| ↑ / ↓ | Move the selection; with Shift, extend it |

The menu also has **New folder**, **New file**, **Permissions** (read, write and execute for
owner, group and others, or the octal value), **Copy path**, and hidden files. Click the
path to type one. Click a column header to sort; folders stay first.

## Copy and move

**Copy to …** sends the selection to the pane across, into the folder it shows. **Move to …**
does the same and removes the originals. With more than one pane across, both ask which.

- **On the same machine** — this computer in two panes, or one machine in two — a move is a
  rename: instant, nothing copied.
- **Between two machines**, a move is a copy, then the originals are deleted once the whole
  copy has landed. Cancelled or failed half-way, the originals stay.
- `/` and the home folder are never moved, and a folder cannot move into itself.

A folder travels with what it holds. Symbolic links inside are not followed, so a copy
cannot leave the folder it was asked for.

### Dragging

Drag a selection onto another pane, or onto a folder in it. A drag copies; press **Shift**
once the drag has started to move instead. Held before the click, Shift selects instead of
dragging — the browser engine decides that, not Rite.

On the desktop, files and folders dragged from your file manager land in the folder under
the pointer. They are always copied, never removed from your disk.

### A name already taken

One question, before anything is written, for every name that collides:

- **Replace** — a file is overwritten; a folder is merged, the files that collide replaced.
- **Keep both** — the copy takes a free name: `report (1).pdf`.
- **Skip** — nothing happens.

## Transfers

Copies run in the background. The panel at the bottom right shows each one with its
progress, a **Cancel** button and how it ended; *Clear finished* empties it. The panes
showing the destination, and the source of a move, refresh when a transfer ends.

Each file is written under a hidden temporary name and renamed into place, so a cancelled
or failed transfer never leaves a partial file under the name you asked for.

### Archives

A folder of 200 files or more, going to or from a machine, travels as one `.tar.gz`
stream: packed where it is, unpacked where it goes, never stored whole anywhere. It lands
in a hidden folder beside its destination and is renamed into place once complete. The
panel shows it as *archive*, with the compressed size sent so far.

The machines involved need `tar` and `gzip`; without them, the folder is copied file by
file instead.

## In a browser

A server never shows its own disk — a container least of all, with or without accounts.
"This computer" exists only in the desktop app, where it is your machine.

**Download** saves a machine's file to your computer: the browser asks the server for a
one-time link, valid 30 seconds for that file only, and downloads it itself, straight to
disk. The file streams from the machine through the server in chunks, whatever its size;
your session token never appears in the link.

Files picked with the upload button, or dropped from your file manager onto a machine's
pane, are uploaded into the folder it shows.

## Not yet

- Dragging a file out of Rite onto your desktop.
- SCP, for a server without `sftp-server`.

## Related

- [Layouts](LAYOUTS.md) — `kind = "files"` in a layout.
- ADR 0034 — why files are a pane and the local side is the client's.
