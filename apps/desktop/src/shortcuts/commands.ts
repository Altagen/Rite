/**
 * Every keyboard command the app has, and what it is bound to by default.
 *
 * One table. Before this there were four shortcuts written inline in two components
 * as `if (e.ctrlKey && …)`, which is why `Ctrl+F` accepted Cmd and `Ctrl+W` did not —
 * nothing was comparing them, because there was nowhere to compare them.
 *
 * Imports nothing at all — not even `binding.ts` — so the standalone check can load
 * it beside the matcher and hold these defaults to the rules there. Anything that
 * needs both the table and the parser lives in `store.ts`, which no check loads.
 */

export interface ShortcutCommand {
  /**
   * The command's id, and the stem of its two strings in the locales:
   * `shortcuts.cmd.<id>.label` and `.description`. `t()` splits on dots, so an id
   * like `pane.close` nests the way the rest of the file does. The strings are not
   * here because this module has to import nothing — and because the app has a
   * French locale, and a settings screen in one language is not a settings screen.
   * `e2e/i18n-check.mjs` holds every id below to having both, in both locales.
   */
  id: string;
  /**
   * `Mod` is Cmd on macOS, Ctrl elsewhere — see binding.ts.
   *
   * Optional, because a command worth running is not always a command worth a chord. An
   * action with no default is still listed by the palette and still assignable a chord in
   * Settings; it simply ships without one. Only a handful of chords can be good, and a
   * table that required one would either invent bad ones or hide the actions.
   */
  defaultBinding?: string;
  /**
   * The default in a browser tab, when the desktop's cannot reach the page there. Chrome and
   * Firefox keep Ctrl+Tab for their own tabs and never hand it to a page.
   *
   * `null` is "no chord in a browser": the browser keeps the desktop's chord, and no other
   * is worth taking from the shell. The palette still runs the command there, and a chord
   * can be assigned in Settings, which beats a cheatsheet promising a key that reopens the
   * browser's own tab instead.
   */
  browserBinding?: string | null;
}

/**
 * Defaults, and the two that are deliberately not what they used to be:
 *
 *   * every one of them uses `Mod`, so Cmd works on a Mac for all of them rather
 *     than for search alone;
 *   * splitting vertically moved off `Mod+Shift+V`, which is **paste** in
 *     gnome-terminal, konsole and xfce4-terminal. A terminal emulator that steals
 *     paste to split a pane is a terminal emulator people stop using, and we were
 *     about to add copy/paste bindings on top of it. `Mod+Shift+D` is free in those
 *     three and is iTerm2's split, so it is the least surprising replacement.
 *     Anyone who wants the old chord can set it back — that is the point of the
 *     engine — but it cannot be what we ship.
 */
export const SHORTCUT_COMMANDS: ShortcutCommand[] = [
  // `Mod+Shift+…` throughout, and not `Mod+…`: where Mod is Ctrl, the bare chord is the
  // shell's — see `isReservedText` below for the measurement. Ctrl+Shift+W is also what
  // closes a tab in gnome-terminal, so the chord reads the way a terminal user expects.
  { id: 'pane.close', defaultBinding: 'Mod+Shift+W' },
  { id: 'pane.splitHorizontal', defaultBinding: 'Mod+Shift+H' },
  { id: 'pane.splitVertical', defaultBinding: 'Mod+Shift+D' },
  // Ctrl+Shift+F is find in gnome-terminal; Ctrl+F alone is readline's `forward-char`.
  { id: 'pane.search', defaultBinding: 'Mod+Shift+F' },
  // Moving between panes, by direction. Ctrl+Alt+arrow and not Ctrl+arrow or Alt+arrow:
  // those two are readline's and fish's word motions, which xterm encodes as ESC[1;5D and
  // ESC[1;3D. Ctrl+Alt+arrow (ESC[1;7D) is bound by neither, is free in gnome-terminal,
  // konsole and xfce4-terminal, and KGlobalAccel reported all four free on Plasma 6. On a
  // Mac it reads Cmd+Option+arrow, which is iTerm2's own chord for the same thing.
  { id: 'pane.focusLeft', defaultBinding: 'Mod+Alt+ArrowLeft' },
  { id: 'pane.focusRight', defaultBinding: 'Mod+Alt+ArrowRight' },
  { id: 'pane.focusUp', defaultBinding: 'Mod+Alt+ArrowUp' },
  { id: 'pane.focusDown', defaultBinding: 'Mod+Alt+ArrowDown' },
  // One pane fills its tab, and the same chord puts the layout back. Mod+Shift+Enter is
  // iTerm2's "maximize active pane", is bound by neither gnome-terminal, konsole nor
  // xfce4-terminal, and a shell reads Ctrl+Shift+Enter as a plain Enter, which the Enter
  // key already sends. Enter is also far from K, U and P, the keys some keyboards drop
  // Shift on.
  { id: 'pane.zoom', defaultBinding: 'Mod+Shift+Enter' },
  // The focused pane trades places with its neighbour on that side. No default: the
  // natural chord, Ctrl+Alt+Shift+arrow, moves a window to another workspace on GNOME.
  // The palette has them, a chord can be set in Settings, and a drag onto a pane's
  // centre does the same with the mouse.
  { id: 'pane.swapLeft' },
  { id: 'pane.swapRight' },
  { id: 'pane.swapUp' },
  { id: 'pane.swapDown' },
  // The last closed pane or tab, again: every browser's and editor's chord for reopening
  // what was just closed, and new tab in gnome-terminal and konsole, whose chords Rite
  // already does not follow (Ctrl+Shift+W closes a pane here). A browser keeps
  // Ctrl+Shift+T for its own tabs and never hands it to a page, so the web build ships it
  // without a chord rather than with one that reopens a browser tab.
  { id: 'pane.reopen', defaultBinding: 'Mod+Shift+T', browserBinding: null },
  // Locking is a safety reflex — the thing you do when you stand up — and it had no chord
  // at all while four pane commands did. It needs one now that the button moved into the
  // pastille's menu: a keystroke is better than the single click it replaced, and much
  // better than a click plus an aim. Mod+Shift+L is free in gnome-terminal, konsole and
  // xfce4-terminal, and is not one of the two RESERVED_BINDINGS below.
  { id: 'vault.lock', defaultBinding: 'Mod+Shift+L' },
  // The palette's own chord. It shipped as `Mod+K`, the editors' chord, on the grounds
  // that it is free in gnome-terminal, konsole and xfce4-terminal — and that is exactly
  // why it was not free: the emulator passing it through is how `Ctrl+K` reaches readline,
  // where it is `kill-line`. A terminal client that eats kill-line to open a menu is
  // broken, whatever the muscle memory says. Taken on the window in the capture phase like
  // the rest, because it has to open from inside a terminal — which claims most of the
  // keyboard, and that is the point.
  //
  // Then `Mod+Shift+K`, until 0.2.11: on an MSI GK30 it never reached the page, nor Brave's,
  // while Mod+Shift+J and Mod+Shift+O did. evtest showed why: the keyboard itself lets go
  // of Left Shift in the same report that K goes down, and sometimes drops the K as well —
  // matrix key-blocking, before any software. U and P go the same way. A default has to
  // survive the keyboards people own. `Mod+Shift+Space` came through intact there, is free
  // in gnome-terminal, konsole and xfce4-terminal, and sends nothing a shell reads.
  { id: 'palette.open', defaultBinding: 'Mod+Shift+Space' },
  // Ships WITHOUT a chord, which is the point of the palette: this is worth finding and
  // not worth one of the few good chords. A person who disagrees can assign one in
  // Settings, where it appears beside the rest.
  { id: 'settings.open' },
  // The cheatsheet. Spelled `?` and not `/`, because the matcher compares `event.key`
  // with the modifiers held and `?` is what both AZERTY (Shift+comma) and US (Shift+/)
  // report — so one default works on both, and naming the cap instead of the key would
  // have shipped a chord that fires on neither.
  { id: 'shortcuts.cheatsheet', defaultBinding: 'Mod+Shift+?' },
  // No default chord, deliberately. The good ones are scarce, and for a mode whose cost of
  // being forgotten is a command running on machines nobody meant to touch, a badge that
  // is impossible to miss and one click to stop is worth more than a chord nobody
  // remembers under pressure. The palette finds it; a chord can be assigned in Settings.
  { id: 'terminal.broadcast' },
  // The files view: this computer and machines side by side. The toolbar has the button;
  // the palette finds it by name, and a chord can be set in Settings.
  { id: 'files.open' },
  // The snippets library, aimed at the focused pane (0.3.2: a place to manage them, and a
  // chord to reach it). `Mod+Shift+S` and not `Mod+S`, for the reason `isReservedText`
  // gives: a bare Ctrl+letter belongs to the shell, and Ctrl+S is XOFF. Not bound by
  // gnome-terminal or xfce4-terminal, and reassignable in Settings like every other.
  { id: 'snippets.open', defaultBinding: 'Mod+Shift+S' },
  // The palette, narrowed to the layouts: each one is also a row of the full palette once a
  // query is typed. No default: the obvious chord, Mod+Shift+P, is one of the keys the MSI
  // GK30 drops Shift on (see `palette.open`), and the good chords left are few. A chord can
  // be assigned in Settings.
  { id: 'layouts.launch' },
  // What is on screen, written into the layouts document as one more layout. No default:
  // done once in a while, and the palette and the Layouts menu both offer it.
  { id: 'layouts.saveCurrent' },
  // A browser's chord for the next and the previous tab. Ctrl+Tab reaches a shell as a
  // plain Tab, which the Tab key already sends, so the terminal loses nothing. On a Mac,
  // Cmd+Tab is the system's application switcher and never arrives: a chord can be
  // assigned there in Settings.
  { id: 'tab.next', defaultBinding: 'Mod+Tab', browserBinding: 'Alt+PageDown' },
  { id: 'tab.previous', defaultBinding: 'Mod+Shift+Tab', browserBinding: 'Alt+PageUp' },
];

/** Every command id, whether or not it ships with a chord. */
export const COMMAND_IDS: string[] = SHORTCUT_COMMANDS.map((c) => c.id);

/**
 * Chords the app must not take, whatever the user asks.
 *
 * These are the terminal's own, and a terminal client that eats them is broken in a
 * way no setting excuses. Taking `Mod+Shift+V` is how the old vertical-split default
 * broke paste on three Linux terminals at once.
 */
export const RESERVED_BINDINGS = ['Mod+Shift+C', 'Mod+Shift+V'];

/**
 * Is this chord one the terminal needs for itself?
 *
 * Two rules, and the second is a SPACE rather than a list.
 *
 * Where `Mod` is Ctrl, a bare `Mod+<letter>` is the shell's. Measured, not assumed:
 * `bind -P` in bash reports a readline binding for Ctrl+ a b d e f g h i j k l m n o p q
 * r s t u v w x y — every letter but c and z, and those two are the tty driver's own
 * (SIGINT, SIGTSTP), which is stronger still. fish binds the same family. So there is no
 * bare Ctrl+letter left to take, and enumerating twenty-six entries would only hide that.
 *
 * This is where three shipped defaults went wrong. `Mod+W` took `unix-word-rubout`,
 * `Mod+F` took `forward-char`, and `Mod+K` took `kill-line` — the palette's chord, eating
 * the most-used editing key in the shell. The reasoning recorded above them was that those
 * chords are "free in gnome-terminal, konsole and xfce4-terminal", which is true and is
 * precisely the problem: free in the EMULATOR means the emulator passes the key through to
 * the shell. Nothing here guards on focus either — the handler is on `window` in the
 * capture phase and calls `preventDefault`, so the key never reaches the PTY at all.
 *
 * `isMac` is passed in rather than read, the same way `matchesBinding` takes it, so this
 * file still imports nothing and the standalone check can hold both arms. The default is
 * the Ctrl reading: assuming the stricter platform errs toward leaving the shell alone.
 */
export function isReservedText(text: string, isMac = false): boolean {
  if (RESERVED_BINDINGS.includes(text)) return true;
  // On a Mac `Mod` is Cmd, which readline never sees, so Cmd+K stays a good chord there.
  return !isMac && /^Mod\+[A-Z]$/.test(text);
}
