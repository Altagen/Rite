// Unit gate for the terminal diagnostic (apps/desktop/src/utils/terminalDiagnostics.ts).
//
// The instrument exists to tell three faults apart, and the only thing that makes it worth
// trusting is that its verdict is right. A capture that says "buffer and DOM agree" when
// they do not sends the next session after the paint while the fault is in the buffer —
// which is worse than no instrument, because it carries authority.
//
// So the arithmetic is tested against the shipped module, not a copy of it. Node strips
// TypeScript types natively, and the module imports nothing but types —
// `@xterm/addon-serialize` is loaded dynamically inside the chord
// handler and never reached from here.
//
// Run from the repo root: `node e2e/terminal-diagnostics-check.mjs`
import assert from 'node:assert/strict';
import {
  captureTerminalDiagnostic,
  formatTerminalDiagnostic,
  attachTerminalDiagnostics,
  TERMINAL_DIAG_PREF,
} from '../apps/desktop/src/utils/terminalDiagnostics.ts';

let passed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.message}`);
    process.exitCode = 1;
  }
};

/* A terminal and a container, reduced to what the capture reads. `bufferLines` is what
   xterm believes; `domLines` is what the renderer left in the DOM. Giving them different
   contents is the whole point: that divergence is the finding. */
const fakeTerm = (bufferLines, { cols = 80, rows = 3, options = {} } = {}) => ({
  cols,
  rows,
  options: { fontFamily: 'JetBrains Mono', fontSize: 14, ...options },
  buffer: {
    active: {
      viewportY: 0,
      getLine: (i) =>
        i < bufferLines.length ? { translateToString: () => bufferLines[i] } : undefined,
    },
  },
});

/* The screen element is sized by xterm as cell width x columns, which is where the
   capture reads the cell from. The `.xterm-char-measure-element` here is a decoy holding
   a different width, because that is what xterm 6 leaves there: the DOM renderer's glyph
   cache, the last character it measured. Reading it was this module's first bug. */
const fakeContainer = (
  domLines,
  { cellWidth = 8, cols = 80, screenWidth = cellWidth * cols, letterSpacing = '' } = {},
) => {
  const rowEls = domLines.map((text) => ({ textContent: text }));
  return {
    querySelector: (sel) => {
      if (sel === '.xterm-rows') return { children: rowEls, style: { letterSpacing } };
      if (sel === '.xterm-char-measure-element')
        return {
          textContent: 'iiii',
          getBoundingClientRect: () => ({ width: 4 * (cellWidth + 0.37) }),
        };
      if (sel === '.xterm-screen') return { getBoundingClientRect: () => ({ width: screenWidth }) };
      if (sel === 'canvas') return null;
      return null;
    },
  };
};

const capture = (bufferLines, domLines, opts = {}) =>
  captureTerminalDiagnostic(
    fakeTerm(bufferLines, opts),
    fakeContainer(domLines, opts),
    opts.themeName ?? 'dark',
    opts.serialized ?? '',
  );

console.log('the terminal diagnostic reports the layer it actually found:');

check('a buffer and a DOM that agree report no mismatch', () => {
  const d = capture(['one', 'two', 'three'], ['one', 'two', 'three']);
  assert.equal(d.mismatches.length, 0);
  assert.match(formatTerminalDiagnostic(d), /buffer and DOM agree on every row/);
});

check('a stale DOM row is named, and only that row', () => {
  // The symptom: the buffer moved on, the DOM still holds what was there before.
  const d = capture(['hello', 'two', 'three'], ['hellXX', 'two', 'three']);
  assert.equal(d.mismatches.length, 1, 'one row disagrees');
  assert.equal(d.mismatches[0].n, 0);
  assert.equal(d.mismatches[0].buffer, 'hello');
  assert.equal(d.mismatches[0].dom, 'hellXX');
  assert.match(formatTerminalDiagnostic(d), /LAYER 2: 1 row\(s\)/);
});

check('trailing blanks are not a disagreement', () => {
  // xterm pads a line to the grid width and the DOM does not, which would otherwise make
  // every single row a finding and bury the real one.
  const d = capture(['one   ', 'two'], ['one', 'two\t ']);
  assert.equal(d.mismatches.length, 0);
});

check('a space xterm wrote as U+00A0 is not a disagreement, a real change still is', () => {
  // Seen on a bold heading in Claude's answer: every space of the row came back as a
  // no-break space, and every checkpoint after it reported a false layer 2.
  const d = capture(
    ['● L’histoire des terminaux', 'two'],
    ['● L’histoire\u00a0des\u00a0terminaux', 'twX'],
  );
  assert.equal(d.mismatches.length, 1, 'only the row that really differs');
  assert.equal(d.mismatches[0].n, 1);
});

check('a no-break space the program wrote itself is not a disagreement either', () => {
  // Claude Code writes U+00A0 after its prompt glyph; the DOM gave it back as a space.
  const d = capture(['\u276f\u00a0Try "edit"', 'two'], ['\u276f Try "edit"', 'twX']);
  assert.equal(d.mismatches.length, 1, 'only the row that really differs');
  assert.equal(d.mismatches[0].n, 1);
});

check('a row the renderer never produced is distinguished from an empty one', () => {
  // `null` means there is no row element at all; '' means there is one and it is blank.
  const d = capture(['one', 'two', 'three'], ['one']);
  assert.equal(d.rows[1].dom, null);
  assert.equal(d.rows[2].dom, null);
  // A missing element is not counted as a mismatch: a canvas renderer has none at all,
  // and reporting 24 findings for that would say nothing about this fault.
  assert.equal(d.mismatches.length, 0);
});

check('the renderer is named from what it left behind', () => {
  assert.equal(capture(['a'], ['a']).renderer, 'dom');
  const noRows = captureTerminalDiagnostic(
    fakeTerm(['a']),
    { querySelector: (sel) => (sel === 'canvas' ? {} : null) },
    'dark',
    '',
  );
  assert.equal(noRows.renderer, 'canvas-or-webgl');
  const neither = captureTerminalDiagnostic(
    fakeTerm(['a']),
    { querySelector: () => null },
    null,
    '',
  );
  assert.equal(neither.renderer, 'unknown');
});

check('a cell width off the physical pixel grid is flagged', () => {
  // The layer-3 suspect: the DOM renderer multiplies this width per column, so a width
  // that is not a whole number of PHYSICAL pixels puts each glyph a fraction to the side
  // of the one it replaces — which is two sets of characters merging.
  //
  // The question is about PHYSICAL pixels, and the last case is the one that says so:
  // 8.5 CSS pixels is fractional, and on a doubled display it is 17 physical pixels and
  // perfectly aligned. A test that only ever asked whether the CSS width was whole would
  // agree with a version of this that never looked at the ratio at all.
  const at = (ratio, cellWidth) => {
    globalThis.devicePixelRatio = ratio;
    try {
      return capture(['a'], ['a'], { cellWidth });
    } finally {
      globalThis.devicePixelRatio = 1;
    }
  };

  assert.equal(at(1, 8).paint.cellOnWholePixel, true, '8 x 1 = 8, whole');
  assert.equal(at(1, 8.4).paint.cellOnWholePixel, false, '8.4 x 1 = 8.4, not whole');
  assert.equal(at(1.25, 8.4).paint.cellOnWholePixel, false, '8.4 x 1.25 = 10.5, not whole');
  assert.equal(at(1.25, 8.8).paint.cellOnWholePixel, true, '8.8 x 1.25 = 11, whole');
  assert.equal(
    at(2, 8.5).paint.cellOnWholePixel,
    true,
    '8.5 x 2 = 17: fractional in CSS pixels, exact in physical ones',
  );

  const d = at(1.25, 8.4);
  assert.ok(Math.abs(d.paint.cellWidth - 8.4) < 1e-9, 'the cell is the screen over the columns');
  assert.equal(d.paint.devicePixelRatio, 1.25, 'and the ratio it was judged against');
});

check('the cell is what the renderer steps by, not a glyph from its width cache', () => {
  // 1.25 x 8.8 = 11 physical pixels: aligned. The decoy measure element says 9.17, which
  // would flag it. A capture that read the decoy reports the wrong layer-3 verdict on every
  // real xterm while agreeing with a fake that put the cell there.
  globalThis.devicePixelRatio = 1.25;
  try {
    const d = capture(['a'], ['a'], { cols: 100, cellWidth: 8.8, letterSpacing: '0.42px' });
    assert.ok(Math.abs(d.paint.cellWidth - 8.8) < 1e-9, `cell ${d.paint.cellWidth}`);
    assert.equal(d.paint.cellOnWholePixel, true);
    assert.equal(d.paint.letterSpacing, '0.42px', 'the renderer correction is carried');
    assert.match(formatTerminalDiagnostic(d), /letterSpacing=0\.42px/);
  } finally {
    globalThis.devicePixelRatio = 1;
  }
});

check('a container with nothing to measure says so instead of guessing', () => {
  const d = captureTerminalDiagnostic(fakeTerm(['a']), { querySelector: () => null }, null, '');
  assert.equal(d.paint.cellWidth, null);
  assert.equal(d.paint.cellOnWholePixel, null);
  assert.equal(d.paint.screenWidth, null);
  assert.equal(d.paint.letterSpacing, null);
});

check('the capture carries the font, the theme and the grid it was taken at', () => {
  const d = capture(['a'], ['a'], {
    cols: 203,
    rows: 1,
    themeName: 'translucent',
    options: { allowTransparency: true, fontFamily: 'Fira Code', fontSize: 13 },
  });
  assert.deepEqual(d.grid, { cols: 203, rows: 1 });
  assert.equal(d.theme.name, 'translucent');
  assert.equal(d.theme.allowTransparency, true);
  assert.deepEqual(d.font, { family: 'Fira Code', size: 13 });
});

check('nothing is registered while the preference is off', () => {
  // The gate: a diagnostic that holds screen contents must not be listening by default.
  assert.equal(TERMINAL_DIAG_PREF, 'rite.terminalDiag', 'the key the caller reads');
  const added = [];
  const el = {
    addEventListener: (...a) => added.push(a),
    removeEventListener: () => {},
    querySelector: () => null,
  };
  const detach = attachTerminalDiagnostics(el, {
    enabled: () => false,
    term: () => null,
    themeName: () => null,
    deliver: () => true,
  });
  assert.equal(added.length, 0, 'the chord must not be bound when the preference is off');
  assert.doesNotThrow(detach, 'the no-op detach is still callable');

  // And it IS bound when it is on, or the instrument would never fire.
  const on = attachTerminalDiagnostics(el, {
    enabled: () => true,
    term: () => null,
    themeName: () => null,
    deliver: () => true,
  });
  assert.equal(added.length, 1, 'one listener, in the capture phase');
  assert.equal(added[0][0], 'keydown');
  assert.equal(added[0][2], true, 'capture, so the chord never reaches the shell');
  assert.doesNotThrow(on);
});

console.log(`\n${passed} checks passed`);
