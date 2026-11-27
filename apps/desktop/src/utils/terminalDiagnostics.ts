/**
 * A capture of what the terminal believes it shows, for a fault that only appears where no
 * test can watch.
 *
 * THE SYMPTOM. In the desktop client, characters from an earlier line stay on screen and
 * new text is drawn across them, the two sets of glyphs merging into something unreadable.
 * It is purely visual: the bytes that leave on Enter are exactly what was typed, and a
 * clean sentence arrives clean at the other end however garbled it looked. The remnant can
 * surface at any moment — a newline in an empty text area inside a full-screen program is
 * enough to bring a line back from above.
 *
 * WHY AN INSTRUMENT AND NOT A FIX. "Characters draw over each other" has three possible
 * homes, and they take three different repairs:
 *
 *   1. xterm's BUFFER holds the remnant — an erase-in-line, a scroll region or a reflow was
 *      mishandled, and the renderer is drawing faithfully what it was given. Swapping the
 *      renderer would hide nothing.
 *   2. The buffer is clean and THE DOM the renderer produced holds the remnant — the DOM
 *      renderer failed to rewrite the rows it should have.
 *   3. Buffer and DOM are both clean, and only the PIXELS are stale — the engine did not
 *      repaint what it was told to. This is WebKitGTK's to answer, and the practical escape
 *      is a renderer that paints a texture instead of positioning spans.
 *
 * Layers 1 and 2 are readable from JavaScript. Layer 3 is not, and is reached by
 * elimination: if both come back clean while the screen is visibly wrong, it is the paint.
 * Guessing between the three and shipping the guess is how the accent bug of 0.2.7 nearly
 * went out with a fix for the wrong half.
 *
 * ALSO CAPTURED, because they are the measurements most likely to explain layer 3: the
 * device pixel ratio and the measured cell width. The DOM renderer positions every cell by
 * multiplying a cell width that is frequently fractional; a display at 125% or 150% makes
 * each row's arithmetic land between physical pixels, and a glyph drawn a fraction to the
 * side of the one it replaces is exactly two sets of characters merging.
 *
 * OFF BY DEFAULT, AND IT HOLDS SCREEN CONTENTS. A capture is the text of the terminal:
 * whatever was on screen, which can be anything. So it is gated on a preference, it is
 * written only when someone presses the chord, and it goes to the clipboard and the console
 * and nowhere else — never to disk, never over the network. Same reasoning as
 * `RITE_TRACE_INPUT` on the server side, which logs keystrokes and is an environment
 * variable for it.
 *
 * TURN IT ON. In the desktop shell, preferences live in `device.json` beside the vault
 * roster (utils/deviceStore.ts explains why not localStorage):
 *
 *     ~/.local/share/rite/device.json   →   "rite.terminalDiag": "1"
 *
 * Then Ctrl+Shift+Y (Cmd+Shift+Y on macOS) with the terminal focused, at the moment the
 * screen is wrong. The chord is deliberately NOT in `shortcuts/commands.ts`: a diagnostic
 * has no business in the command palette or the cheatsheet, where every entry is a promise
 * to a user. Nothing is installed at all when the preference is absent, so it can collide
 * with nothing.
 */
import type { Terminal as XTerm } from '@xterm/xterm';

/**
 * The preference that turns a capture on, named here and read by the caller.
 *
 * This module imports NOTHING at runtime, and `deviceStore` is what it would otherwise
 * have imported. Keeping it out is deliberate twice over: the caller already knows where a
 * machine's preferences live, and a module with no runtime imports is one `node` can load
 * straight from source, which is what `e2e/terminal-diagnostics-check.mjs` does to test
 * the verdict against the shipped code rather than a transcription of it.
 */
export const TERMINAL_DIAG_PREF = 'rite.terminalDiag';

/** One row, as each layer holds it. */
export interface DiagRow {
  n: number;
  /** What xterm's buffer says, trailing blanks trimmed. */
  buffer: string;
  /** What the renderer put in the DOM, or null if there is no row element for it. */
  dom: string | null;
}

export interface TerminalDiagnostic {
  at: string;
  grid: { cols: number; rows: number };
  /** The renderer in use, by what it left in the DOM. */
  renderer: 'dom' | 'canvas-or-webgl' | 'unknown';
  paint: {
    devicePixelRatio: number;
    /** The width the renderer steps by per column; fractional values are the interesting ones. */
    cellWidth: number | null;
    /** Whether that width lands on a whole physical pixel at this ratio. */
    cellOnWholePixel: boolean | null;
    screenWidth: number | null;
    /** The correction the DOM renderer applies between glyph advance and cell, as set. */
    letterSpacing: string | null;
  };
  font: { family: string; size: number };
  theme: { name: string | null; allowTransparency: boolean };
  /** Rows where the buffer and the DOM disagree — the answer to layer 1 vs layer 2. */
  mismatches: DiagRow[];
  rows: DiagRow[];
  /** The viewport with its escape sequences, for a remnant that plain text cannot show. */
  serialized: string;
  engine: string;
}

/**
 * Row elements of the DOM renderer, in order. Empty for a canvas renderer. xterm writes
 * some spaces as U+00A0 (DomRendererRowFactory: a lone space, a space in a span it
 * spaces out), so a row reads them back as spaces — the same cell, not a disagreement.
 */
const domRows = (container: HTMLElement): string[] => {
  const rows = container.querySelector('.xterm-rows');
  if (!rows) return [];
  return Array.from(rows.children).map((el) =>
    (el.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+$/, ''),
  );
};

/**
 * The width the renderer steps by, in CSS pixels: the screen element's width over the
 * column count.
 *
 * NOT `.xterm-char-measure-element`, which is what this read first. In xterm 6 the cell is
 * measured on an OffscreenCanvas wherever one exists, and the elements of that class
 * belong to the DOM renderer's width cache: each holds whichever character it measured
 * last, repeated. Its width is a glyph advance, not the cell, and the difference between
 * the two is exactly the correction under suspicion. xterm sizes the screen element as
 * `css.cell.width * cols` (DomRenderer._updateDimensions), so this division gives back the
 * number the renderer positions with.
 */
const measuredCell = (container: HTMLElement, cols: number): number | null => {
  const screen = container.querySelector('.xterm-screen');
  if (!screen || cols <= 0) return null;
  const w = screen.getBoundingClientRect().width / cols;
  return Number.isFinite(w) && w > 0 ? w : null;
};

/**
 * Read all three layers at one instant. Pure with respect to the terminal: it writes
 * nothing and sends nothing, so a capture cannot be what changed the screen.
 */
export function captureTerminalDiagnostic(
  term: XTerm,
  container: HTMLElement,
  themeName: string | null,
  serialized: string,
): TerminalDiagnostic {
  const buffer = term.buffer.active;
  const dom = domRows(container);
  const rows: DiagRow[] = [];
  for (let i = 0; i < term.rows; i++) {
    const line = buffer.getLine(buffer.viewportY + i);
    rows.push({
      n: i,
      // Read the same way as the DOM row: a program can write U+00A0 itself (Claude
      // Code puts one after its ❯), and the renderer may draw it either way.
      buffer: (line?.translateToString(true) ?? '').replace(/\u00a0/g, ' ').replace(/\s+$/, ''),
      dom: i < dom.length ? dom[i] : null,
    });
  }

  const cellWidth = measuredCell(container, term.cols);
  const ratio = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
  const screen = container.querySelector('.xterm-screen');

  return {
    at: new Date().toISOString(),
    grid: { cols: term.cols, rows: term.rows },
    renderer:
      dom.length > 0 ? 'dom' : container.querySelector('canvas') ? 'canvas-or-webgl' : 'unknown',
    paint: {
      devicePixelRatio: ratio,
      cellWidth,
      // A cell width that is not a whole number of physical pixels is the arithmetic that
      // puts one glyph a fraction to the side of the one it is meant to replace.
      cellOnWholePixel: cellWidth === null ? null : Math.abs((cellWidth * ratio) % 1) < 0.001,
      screenWidth: screen ? screen.getBoundingClientRect().width : null,
      letterSpacing:
        (container.querySelector('.xterm-rows') as HTMLElement | null)?.style.letterSpacing || null,
    },
    font: {
      family: String(term.options.fontFamily ?? ''),
      size: Number(term.options.fontSize ?? 0),
    },
    theme: { name: themeName, allowTransparency: term.options.allowTransparency === true },
    mismatches: rows.filter((r) => r.dom !== null && r.dom !== r.buffer),
    rows,
    serialized,
    engine: typeof navigator === 'undefined' ? '' : navigator.userAgent,
  };
}

/** The capture as text, with the verdict first so it is readable without a tool. */
export function formatTerminalDiagnostic(d: TerminalDiagnostic): string {
  const verdict =
    d.mismatches.length > 0
      ? `LAYER 2: ${d.mismatches.length} row(s) where the DOM disagrees with the buffer — the renderer did not rewrite them`
      : 'buffer and DOM agree on every row — if the screen is wrong, it is LAYER 3, the paint';

  const lines = [
    `rite terminal diagnostic  ${d.at}`,
    `verdict      ${verdict}`,
    `grid         ${d.grid.cols}x${d.grid.rows}   renderer: ${d.renderer}`,
    `paint        dpr=${d.paint.devicePixelRatio} cell=${d.paint.cellWidth ?? '?'} ` +
      `onWholePixel=${d.paint.cellOnWholePixel ?? '?'} screen=${d.paint.screenWidth ?? '?'} ` +
      `letterSpacing=${d.paint.letterSpacing ?? '?'}`,
    `font         ${d.font.family} @ ${d.font.size}`,
    `theme        ${d.theme.name ?? '(default)'}  allowTransparency=${d.theme.allowTransparency}`,
    `engine       ${d.engine}`,
    '',
    '--- rows: buffer | dom -------------------------------------------------',
  ];
  for (const r of d.rows) {
    const flag = r.dom !== null && r.dom !== r.buffer ? '!' : ' ';
    lines.push(`${flag}${String(r.n).padStart(3)} B |${r.buffer}|`);
    if (r.dom !== r.buffer) lines.push(`     D |${r.dom ?? '(no row element)'}|`);
  }
  lines.push(
    '',
    '--- serialized viewport ------------------------------------------------',
    d.serialized,
  );
  return lines.join('\n');
}

export interface DiagHost {
  /** Whether the capture chord is wanted. Read once, at attach. */
  enabled: () => boolean;
  term: () => XTerm | null;
  themeName: () => string | null;
  /** Where the capture goes. Returns false if it could not be delivered. */
  deliver: (text: string) => Promise<boolean> | boolean;
}

/**
 * The viewport with its escape sequences. `@xterm/addon-serialize` is imported HERE and
 * only when a chord is pressed: it is the one browser-only dependency this file would
 * otherwise carry, and keeping it out is what lets `e2e/terminal-diagnostics-check.mjs`
 * load the module in node and test the layer arithmetic against the shipped code.
 */
async function serializeViewport(term: XTerm): Promise<string> {
  try {
    const { SerializeAddon } = await import('@xterm/addon-serialize');
    const serializer = new SerializeAddon();
    term.loadAddon(serializer);
    try {
      return serializer.serialize({ scrollback: 0 });
    } finally {
      serializer.dispose();
    }
  } catch {
    // A capture without the escape sequences still answers layer 1 against layer 2.
    return '(serialize unavailable)';
  }
}

/**
 * Listen for the capture chord on `container`. Returns the detach function, or a no-op
 * when the preference is absent — nothing is registered in that case.
 */
export function attachTerminalDiagnostics(container: HTMLElement, host: DiagHost): () => void {
  if (!host.enabled()) return () => {};

  const onKeyDown = (e: Event) => {
    const ke = e as KeyboardEvent;
    if (!ke.shiftKey || (!ke.ctrlKey && !ke.metaKey)) return;
    // `code` and not `key`: with Shift held, `key` is the shifted cap, which differs by
    // layout — and this has to work on AZERTY.
    if (ke.code !== 'KeyY') return;
    const term = host.term();
    if (!term) return;
    // Swallowed, so the chord never reaches the shell as input.
    e.preventDefault();
    e.stopPropagation();
    void (async () => {
      const text = formatTerminalDiagnostic(
        captureTerminalDiagnostic(term, container, host.themeName(), await serializeViewport(term)),
      );
      // The console is the copy that always lands: a clipboard the engine refuses still
      // leaves the capture somewhere readable.
      console.log(text);
      await host.deliver(text);
    })();
  };

  container.addEventListener('keydown', onKeyDown, true);
  return () => container.removeEventListener('keydown', onKeyDown, true);
}
