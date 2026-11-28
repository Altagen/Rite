/**
 * Copying out of a terminal and pasting into one, by the convention the person chose.
 *
 * MEASURED on both engines before any of it was written — `e2e/desktop-bench` for
 * WebKitGTK, which is the one Rite ships in, and Playwright for Chromium:
 *
 *   - `Ctrl+Shift+C` sent nothing and copied nothing, on EITHER engine. xterm's own
 *     `copyHandler` works (a native `copy` event with a selection yields the text), but
 *     no chord ever fires it: `_keyDown` takes `Ctrl+C` to send `\x03`, which is right for
 *     a terminal and also stops the engine firing its own copy.
 *   - `Ctrl+Shift+V` already pastes on BOTH engines — Chromium maps it to "paste as plain
 *     text", WebKitGTK fires a paste too. It is therefore never claimed here: claiming it
 *     would paste twice.
 *   - a paste with nothing to paste sends `ESC[200~ ESC[201~`: two escape sequences for no
 *     text. xterm's `paste()` has no empty case — it brackets whatever it is given — so a
 *     middle click with an empty clipboard does it every time, on both engines.
 *   - `navigator.clipboard` rejects `NotAllowedError` from an eval and resolves from a real
 *     gesture. It is transient activation, not a permission, so every read and write here
 *     happens inside the handler; an async hop before it would lose the gesture.
 *   - and the activation does NOT survive the context menu: on WebKitGTK a read from
 *     inside `contextmenu` is `NotAllowedError`, while the same read from the `mousedown`
 *     or the `mouseup` of that very click resolves. The right button grants activation;
 *     the event WebKit synthesises from it does not carry it. That is why the right
 *     button is served from a mouse event and `contextmenu` is only cancelled — without
 *     it, `selectRightPaste` did nothing at all.
 *   - and xterm LEAVES THE SELECTION ALONE for the right button: it is still readable at
 *     the mouseup of that click, which is what lets `rightCopyPaste` decide between
 *     copying and pasting by looking at it. Measured, after a scenario that said
 *     otherwise and was wrong about why — the probe that reads the clipboard presses a
 *     key to get its gesture, and a keystroke is what clears a selection.
 *
 * WHAT THE MODES ARE FOR. Terminals disagree about which gesture copies, and the
 * disagreement is old enough that people have habits rather than preferences. Rite follows
 * the one asked for instead of picking a winner. The modes are named after the
 * conventions they reproduce, and `chord` is the default so that nobody's terminal changes
 * behaviour without being asked.
 *
 * ONE THING RITE CANNOT REPRODUCE, and it is the reason `select` is not the default: a
 * webview has no access to the X11 PRIMARY selection. In xterm or urxvt, selecting writes
 * PRIMARY and leaves CLIPBOARD alone, so the two coexist. Here, "selecting copies" means
 * writing the real clipboard on every drag — including a stray one. That is what the mode
 * does, deliberately, and the Settings screen says so.
 *
 * `Mod+Shift+C` stays in `RESERVED_BINDINGS` (shortcuts/commands.ts). That list keeps the
 * rebindable table from taking the chord, which is precisely what lets the terminal own
 * it: copying out of a terminal is terminal behaviour, not an app command with a chord.
 *
 * The decision is a pure function, as `plan_vault_command` and `plan_pick_file` are in the
 * shell: `e2e/clipboard-decision-check.mjs` holds the whole table across every mode, and
 * the DOM half below stays thin enough to read. Neither engine can test the empty paste
 * honestly — a synthetic `paste` with empty data is reported cancelled and delivers
 * nothing, and a real middle click pastes whatever X11 holds, which a page cannot clear —
 * so that one is asserted on the real engine by the bench.
 */

/**
 * Which convention this terminal follows.
 *
 *   `chord`             Ctrl+Shift+C copies. The engine pastes on Ctrl+Shift+V, and a
 *                       middle click pastes. What Rite has always done, and the default.
 *   `select`            Selecting copies, as xterm and urxvt do with PRIMARY — except that
 *                       here it writes the clipboard, because PRIMARY is unreachable. The
 *                       selection is released once copied. The chord keeps working.
 *   `selectRightPaste`  Selecting copies and a right click pastes, as PuTTY does. The
 *                       engine's own context menu is given up to free the gesture.
 *   `rightCopyPaste`    Selecting does nothing on its own; a right click copies the
 *                       selection and lets it go, and a right click with nothing
 *                       selected pastes. Windows Terminal, mintty and ConEmu. One
 *                       gesture, two meanings, decided by whether anything is selected.
 *   `ctrlC`             Ctrl+C copies WHEN SOMETHING IS SELECTED, as Windows Terminal
 *                       does, and interrupts otherwise.
 */
export type ClipboardMode = 'chord' | 'select' | 'selectRightPaste' | 'rightCopyPaste' | 'ctrlC';

export const CLIPBOARD_MODES: ClipboardMode[] = [
  'chord',
  'select',
  'selectRightPaste',
  'rightCopyPaste',
  'ctrlC',
];

/** The shipped default: what Rite did before the modes existed. */
export const DEFAULT_CLIPBOARD_MODE: ClipboardMode = 'chord';

/** True for a value that names a mode, for reading a configuration file. */
export const isClipboardMode = (v: unknown): v is ClipboardMode =>
  typeof v === 'string' && (CLIPBOARD_MODES as string[]).includes(v);

/** Where the event landed. Mouse events never reach xterm's textarea, keys only do. */
export type ClipboardWhere = 'textarea' | 'terminal' | 'elsewhere';

/**
 * What to do about one event.
 *
 * `paste` means Rite has to do it: the gesture carries no native paste, so the clipboard
 * is read and handed to the terminal. `drop-paste` is the opposite — a native paste that
 * carries nothing and must not reach the shell. `suppress` cancels the event and does
 * nothing else. `ignore` means: not ours, leave it alone.
 *
 * `copy-and-release` copies and then drops the selection. It is a kind of its own and not
 * a flag on `copy` because the two are opposite rules rather than one with an option: a
 * mode that copies on a chord MUST keep the selection, since that is what the next chord
 * would copy, and a mode that copies on selection must not, or the highlight outlives the
 * gesture that made it.
 */
export type ClipboardAction =
  | { kind: 'copy'; text: string }
  | { kind: 'copy-and-release'; text: string }
  | { kind: 'paste' }
  | { kind: 'paste-text'; text: string }
  | { kind: 'drop-paste' }
  | { kind: 'suppress' }
  | { kind: 'ignore' };

/** The facts the decision needs, so it can be taken without a DOM. */
export interface ClipboardEventFacts {
  /** `keydown`, `paste`, `mouseup` or `contextmenu`; anything else is ignored. */
  type: string;
  where: ClipboardWhere;
  mode: ClipboardMode;
  key?: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  /** For a mouseup: which button, as the DOM numbers them (0 left, 1 middle, 2 right). */
  button?: number;
  /** For a keydown or mouseup, what is selected. For a paste, what it carries. */
  text?: string;
  /**
   * A paste that would run line by line has to be confirmed first — the preference is on
   * and the program has not turned bracketed paste on. Decided by the host, which holds
   * both; this module only knows what a line is.
   */
  confirmLines?: boolean;
}

/** True when pasting `text` into a program reading lines would run something. */
export const pasteRunsLines = (text: string): boolean => /[\r\n]/.test(text);

const IGNORE: ClipboardAction = { kind: 'ignore' };

/**
 * True when a mode copies on selection rather than on a chord.
 *
 * `rightCopyPaste` is NOT one of them, and that is the whole difference between it and
 * the two above: there, selecting writes the clipboard, so a stray drag replaces what
 * was on it. Here a drag only selects, and nothing leaves the terminal until the right
 * button is pressed.
 */
const copiesOnSelect = (mode: ClipboardMode): boolean =>
  mode === 'select' || mode === 'selectRightPaste';

/** True when a mode takes the right button, and so gives up the engine's own menu. */
const claimsRightButton = (mode: ClipboardMode): boolean =>
  mode === 'selectRightPaste' || mode === 'rightCopyPaste';

/**
 * The explicit copy chord, available in every mode. `Ctrl+Shift+C` everywhere, because
 * that is what every Linux terminal uses and `Ctrl+C` has to stay SIGINT; plus `Cmd+C` on
 * macOS, where the platform's copy chord does not collide with SIGINT in the first place.
 */
const isCopyChord = (f: ClipboardEventFacts): boolean => {
  if (f.key !== 'c' && f.key !== 'C') return false;
  if (f.metaKey && !f.ctrlKey && !f.shiftKey && !f.altKey) return true; // Cmd+C, macOS
  return !!f.ctrlKey && !!f.shiftKey && !f.metaKey && !f.altKey;
};

/** `Ctrl+C` alone — the interrupt, which only `ctrlC` mode ever borrows. */
const isPlainCtrlC = (f: ClipboardEventFacts): boolean =>
  (f.key === 'c' || f.key === 'C') && !!f.ctrlKey && !f.shiftKey && !f.metaKey && !f.altKey;

/** Decide what one event is for. Pure: no DOM, no clipboard, no side effect. */
export function planClipboard(f: ClipboardEventFacts): ClipboardAction {
  if (f.where === 'elsewhere') return IGNORE;

  if (f.type === 'keydown') {
    // Keys reach xterm through its hidden textarea and nowhere else.
    if (f.where !== 'textarea') return IGNORE;
    if (isCopyChord(f)) {
      // With nothing selected the chord is not ours: claiming it would make a dead key of
      // it, and copying an empty selection would wipe whatever was on the clipboard.
      return f.text ? { kind: 'copy', text: f.text } : IGNORE;
    }
    // Borrowing the interrupt is opt-in, and only with something to copy. Without a
    // selection it stays what it has always been, which is the whole point of the chord.
    if (f.mode === 'ctrlC' && isPlainCtrlC(f) && f.text) {
      return { kind: 'copy', text: f.text };
    }
    return IGNORE;
  }

  if (f.type === 'paste') {
    if (f.where !== 'textarea') return IGNORE;
    if (!f.text) return { kind: 'drop-paste' };
    // Lines that would run go through the host, which asks first. Everything else is the
    // engine's to deliver, bracketed and whole. Nothing is not a paste.
    return f.confirmLines && pasteRunsLines(f.text) ? { kind: 'paste-text', text: f.text } : IGNORE;
  }

  if (f.type === 'mouseup') {
    // The right button, in the two modes that claim it. It is read here and not on
    // `contextmenu` for a measured reason, in the header: the clipboard cannot be read
    // from inside a context menu on WebKitGTK, and can be read from this event of the
    // same click — where the selection is also still readable.
    if (f.button === 2 && claimsRightButton(f.mode)) {
      if (f.mode === 'selectRightPaste') return { kind: 'paste' };
      // One gesture, two meanings, and the selection decides which. Copying releases it,
      // which is what makes the next click a paste — otherwise the same click would copy
      // the same text for ever and pasting would be unreachable.
      return f.text ? { kind: 'copy-and-release', text: f.text } : { kind: 'paste' };
    }
    // Otherwise only the button that selects, and only in a mode that copies on
    // selection. A middle click is the engine's own paste.
    if (!copiesOnSelect(f.mode) || f.button !== 0) return IGNORE;
    // Copied, so the selection has done its work: it goes. Keeping it would leave a
    // terminal highlighted after every drag, with nothing left to do about it — the
    // chord modes keep it because a chord is still to come.
    return f.text ? { kind: 'copy-and-release', text: f.text } : IGNORE;
  }

  if (f.type === 'contextmenu') {
    // Cancelled, and nothing more: the gesture is served on the mouseup of this same
    // click. Taking it still means giving up the engine's own menu, which is why only
    // the modes that claim the button pay for it.
    return claimsRightButton(f.mode) ? { kind: 'suppress' } : IGNORE;
  }

  return IGNORE;
}

/** What the guard needs from its terminal. */
export interface TerminalClipboardHost {
  /** The selected text as xterm sees it — its selection is its own, never a DOM one. */
  selection: () => string;
  /** The convention in force, read per event so a change applies without a remount. */
  mode: () => ClipboardMode;
  /**
   * Hand text to the terminal as a paste. xterm's own `paste()`, so the bracketing and
   * the `bracketedPasteMode` it depends on stay the library's business and not a second
   * implementation of them here.
   */
  paste: (text: string) => void;
  /** Whether a paste that runs lines must be confirmed now (see `confirmLines`). */
  confirmLines?: () => boolean;
  /**
   * Drop the terminal's selection. xterm's own `clearSelection()`, so the highlight and
   * the selection service agree about there being nothing selected.
   */
  release: () => void;
  /** Called when the guard acts, for diagnostics. */
  onTrace?: (what: string) => void;
}

/** True for the hidden textarea xterm keeps for keyboard input. */
const isXtermTextarea = (target: EventTarget | null): boolean =>
  target instanceof HTMLTextAreaElement && target.classList.contains('xterm-helper-textarea');

/**
 * Put `text` on the clipboard from inside the current gesture.
 *
 * Two paths, and the second is not a nicety: `navigator.clipboard` does not exist in an
 * insecure context, which is the web UI served over plain HTTP on a LAN. `copy` is the
 * event xterm's own handler serves, it needs no permission at all, and it fills the
 * clipboard from the same selection service — so the fallback is the library's own path
 * rather than a second implementation.
 */
const writeClipboard = (text: string, trace?: (what: string) => void): void => {
  if (navigator.clipboard?.writeText) {
    // Fired, not awaited: awaiting would not help, and by the time a rejection arrives the
    // gesture is gone, so the fallback there is best-effort rather than a guarantee.
    navigator.clipboard.writeText(text).catch(() => {
      trace?.('writeText rejected, falling back to the copy event');
      viaCopyEvent();
    });
    trace?.(`copied ${text.length} chars through the clipboard API`);
    return;
  }
  trace?.(viaCopyEvent() ? 'copied through the copy event' : 'nothing copied');
};

const viaCopyEvent = (): boolean => {
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  }
};

/**
 * Read the clipboard and hand it over, from inside the current gesture.
 *
 * There is no permission-free fallback for reading, unlike writing: `paste` is an event
 * the engine fires, never one a page can ask for. In an insecure context this does
 * nothing, which is why the mode that needs it is not the default.
 */
const readClipboardInto = (hand: (text: string) => void, trace?: (what: string) => void): void => {
  if (!navigator.clipboard?.readText) {
    trace?.('no clipboard to read — the context is not a secure one');
    return;
  }
  navigator.clipboard
    .readText()
    .then((text) => {
      // Nothing to paste is nothing to send: the same rule as the native path above, or a
      // right click on an empty clipboard would put ESC[200~ ESC[201~ into the shell.
      if (text) hand(text);
      else trace?.('an empty clipboard was not pasted');
    })
    .catch(() => trace?.('readText rejected, so nothing was pasted'));
};

/**
 * Watch `root` for whichever gestures the mode in force claims. Returns the detach
 * function.
 */
export function attachTerminalClipboard(
  root: HTMLElement,
  host: TerminalClipboardHost,
): () => void {
  const handle = (e: Event) => {
    const target = e.target;
    const where: ClipboardWhere = isXtermTextarea(target)
      ? 'textarea'
      : target instanceof Node && root.contains(target)
        ? 'terminal'
        : 'elsewhere';
    const ke = e as KeyboardEvent;
    const action = planClipboard({
      type: e.type,
      where,
      mode: host.mode(),
      key: ke.key,
      ctrlKey: ke.ctrlKey,
      shiftKey: ke.shiftKey,
      metaKey: ke.metaKey,
      altKey: ke.altKey,
      button: (e as MouseEvent).button,
      text:
        e.type === 'paste'
          ? ((e as ClipboardEvent).clipboardData?.getData('text/plain') ?? '')
          : host.selection(),
      confirmLines: e.type === 'paste' ? (host.confirmLines?.() ?? false) : false,
    });
    if (action.kind === 'ignore') return;
    // No mouseup is cancelled: cancelling the one that copies would leave xterm's
    // selection service mid-drag, and the one that serves the right button needs nothing
    // cancelled — xterm has no use for that button. Everything else is claimed before
    // xterm sees it: a copy chord so it does not also reach `_keyDown`, a paste so
    // `handlePasteEvent` never runs, a context menu so the engine's own menu does not
    // open over the gesture that is about to happen.
    if (e.type !== 'mouseup') {
      e.preventDefault();
      e.stopPropagation();
    }
    if (action.kind === 'copy' || action.kind === 'copy-and-release') {
      writeClipboard(action.text, host.onTrace);
      if (action.kind === 'copy-and-release') {
        // AFTER the task, not inside it. This handler runs in the capture phase, so
        // xterm's own mouseup has not finished the drag yet, and clearing under it leaves
        // its selection service holding a range the screen no longer shows. A microtask
        // is not late enough either: the stack empties between two listeners.
        //
        // The cost is named: `writeClipboard`'s fallback fires xterm's `copy` handler,
        // which reads the selection, so a rejection arriving after this timeout copies
        // nothing. That path was already best-effort — by then the gesture is gone.
        setTimeout(() => host.release(), 0);
      }
    } else if (action.kind === 'paste') readClipboardInto(host.paste, host.onTrace);
    else if (action.kind === 'paste-text') host.paste(action.text);
    else if (action.kind === 'drop-paste') host.onTrace?.('an empty paste was dropped');
    else host.onTrace?.('the context menu was cancelled; the paste is on the mouseup');
  };

  // Capture on an ancestor, traversed before the target: xterm registers its own
  // listeners on the textarea and on `.xterm`, and a listener added later on the same
  // element would run second, after the damage.
  const types = ['keydown', 'paste', 'mouseup', 'contextmenu'];
  for (const type of types) root.addEventListener(type, handle, true);

  return () => {
    for (const type of types) root.removeEventListener(type, handle, true);
  };
}
