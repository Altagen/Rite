/**
 * One palette per kind of swatch, in one place (#396).
 *
 * Eight components declared their own hex array for the same job, and nothing made them
 * agree. The visible defect: creating a collection from the workspace offered grey where
 * the panel offered pink, so a pink collection reopened there showed no swatch selected.
 * Measured across the six palettes a user picks from, each failed to offer 9 of the 17
 * colours some other surface can store — the same bug between every pair.
 *
 * Three constants and not one, because the kinds differ. AVATAR is derived
 * (`AVATAR[hash % length]`), so its length and order are load-bearing and are pinned here
 * value by value. COLLECTION and MACHINE are chosen and stored, so what matters is
 * coverage: each is the union of the copies it replaced, and nothing already saved loses
 * its swatch.
 *
 * SINCE 0.3.2 THE MACHINE PALETTE IS ONLY DERIVED. The pickers (`SwatchGrid`) take any
 * `#rrggbb` in a hex field and SUGGEST `SUGGESTED_SWATCHES`; `MACHINE_SWATCHES` stays,
 * value for value, because `labelColor` hashes into it and a change would repaint every
 * label nobody coloured. A stored colour can no longer be orphaned by a palette: the
 * field shows whatever is stored, and nothing between the field and the server checks a
 * colour against a list.
 *
 * Run: node e2e/swatch-palette-check.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { acceptedVocab, darkText, normalizeHex } from '../apps/desktop/src/store/labelsFormat.ts';
import { hexToHsv, hsvToHex } from '../apps/desktop/src/store/colourMath.ts';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');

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

const SWATCHES = 'apps/desktop/src/theme/swatches.ts';
const src = read(SWATCHES);

/** The colours of one exported palette, in source order. */
function palette(name) {
  const m = src.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\]`));
  assert.ok(m, `${name} is no longer exported from ${SWATCHES}`);
  return m[1].match(/#[0-9a-fA-F]{6}/g) ?? [];
}

const AVATAR = palette('AVATAR_SWATCHES');
const COLLECTION = palette('COLLECTION_SWATCHES');
const MACHINE = palette('MACHINE_SWATCHES');
const SUGGESTED = palette('SUGGESTED_SWATCHES');

check('the derived palette keeps its exact length and order', () => {
  // `AVATAR[hash % AVATAR.length]`: a colour added, removed or moved repaints every member.
  // Pinned value by value, because an assertion on the length alone would pass a reorder.
  assert.deepEqual(AVATAR, [
    '#7c9cf5', '#9ece6a', '#e5b567', '#f0a35e',
    '#f7768e', '#bb9af7', '#56c7c0', '#e0af68',
  ]);
});

check('the chosen palettes cover what their copies offered', () => {
  // The 8th colour is where each set drifted, so each union has to hold both answers.
  for (const c of ['#f472b6', '#94a3b8']) {
    assert.ok(COLLECTION.includes(c), `a collection stored as ${c} would show no swatch`);
  }
  for (const c of ['#94a3b8', '#8b93a7']) {
    assert.ok(MACHINE.includes(c), `a machine or folder stored as ${c} would show no swatch`);
  }
});

check('every colour picker is the shared one', () => {
  // The collection screens drew their own row of circles over COLLECTION_SWATCHES, so a
  // collection could take nine colours while a machine took any. One picker now.
  for (const f of [
    'CollectionsPanel.tsx',
    'CollectionEditDialog.tsx',
    'MemberPicker.tsx',
    'ConnectionForm.tsx',
    'CollectionFolderDialog.tsx',
    'LibraryFolderDialog.tsx',
    'LabelManager.tsx',
    'AgentManager.tsx',
  ]) {
    const text = read(`apps/desktop/src/components/${f}`);
    assert.match(text, /<SwatchGrid\b/, `${f} no longer uses SwatchGrid`);
    assert.doesNotMatch(text, /COLLECTION_SWATCHES\.map/, `${f} draws its own swatches again`);
  }
  // Offered nowhere now: kept as the record of what collections could store before 0.3.2.
  const users = readdirSync(resolve(ROOT, 'apps/desktop/src/components')).filter((f) =>
    read(`apps/desktop/src/components/${f}`).includes('COLLECTION_SWATCHES'),
  );
  assert.deepEqual(users, [], 'a component offers the old collection palette again');
});

check('a palette offers each colour once', () => {
  for (const [name, p] of [
    ['AVATAR', AVATAR],
    ['COLLECTION', COLLECTION],
    ['MACHINE', MACHINE],
    ['SUGGESTED', SUGGESTED],
  ]) {
    assert.equal(new Set(p).size, p.length, `${name} offers the same colour twice`);
  }
});

check('the two chosen palettes overlap in exactly the one grey', () => {
  // Measured, not assumed: both drifted to `#94a3b8` as their 8th, so the sets are not
  // disjoint — the first version of this check claimed they were and failed. The other
  // sixteen colours are what make collapsing them a migration rather than an edit, and the
  // overlap is pinned so any further merging has to say what happens to stored values.
  const shared = COLLECTION.filter((c) => MACHINE.includes(c));
  assert.deepEqual(shared, ['#94a3b8'], 'the sets have started to merge without a migration');
});

check('no component declares a palette of its own', () => {
  const dir = 'apps/desktop/src/components';
  const guilty = readdirSync(resolve(ROOT, dir))
    .filter((f) => f.endsWith('.tsx'))
    // Two hex literals in a row is an array of them; one is a lone colour, which the
    // inline-style inventory governs.
    .filter((f) => /'#[0-9a-fA-F]{6}',\s*\n?\s*'#[0-9a-fA-F]{6}'/.test(read(`${dir}/${f}`)));
  assert.deepEqual(guilty, [], 'these grow their own swatch palette again');
});

check('every picker reads the shared module', () => {
  const sites = {
    // Since the collection pickers moved to `SwatchGrid`, they suggest the shared list too.
    'MemberPicker.tsx': ['AVATAR_SWATCHES', 'SUGGESTED_SWATCHES'],
    'TeamsDashboard.tsx': ['AVATAR_SWATCHES'],
    'CollectionsPanel.tsx': ['SUGGESTED_SWATCHES'],
    'CollectionEditDialog.tsx': ['SUGGESTED_SWATCHES'],
    // The pickers suggest one list; the label chips (Labels.tsx) DERIVE from the machine one.
    'CollectionFolderDialog.tsx': ['SUGGESTED_SWATCHES'],
    'LibraryFolderDialog.tsx': ['SUGGESTED_SWATCHES'],
    'ConnectionForm.tsx': ['SUGGESTED_SWATCHES'],
    'AgentManager.tsx': ['SUGGESTED_SWATCHES'],
    // The row editor shows a word nobody coloured as "no colour"; its chip derives.
    'LabelManager.tsx': ['SUGGESTED_SWATCHES'],
    'Labels.tsx': ['MACHINE_SWATCHES'],
  };
  for (const [file, names] of Object.entries(sites)) {
    const text = read(`apps/desktop/src/components/${file}`);
    assert.match(text, /from '\.\.\/theme\/swatches'/, `${file} no longer imports the palettes`);
    for (const n of names) {
      assert.ok(text.includes(n), `${file} no longer uses ${n}`);
    }
  }
});

check('the derived machine palette keeps its exact length and order', () => {
  // `labelColor` falls back to `MACHINE[hash % MACHINE.length]`: a colour added, removed or
  // moved repaints every label nobody coloured, between two versions of the same vault.
  // The pickers stopped offering it in 0.3.2; it stays for this, value by value.
  assert.deepEqual(MACHINE, [
    '#7dcfff', '#7c9cf5', '#5e81ac', '#3d59a1', '#73daca', '#2ac3de', '#56c7c0', '#2a9d8f',
    '#9ece6a', '#73b06f', '#4e9a74', '#2f6f4f', '#f2d08c', '#e5b567', '#c9a227', '#8c6d1f',
    '#ff9e64', '#f0a35e', '#c76b32', '#a1785c', '#f7a8c4', '#f7768e', '#db4b4b', '#9d2449',
    '#bb9af7', '#9d7cd8', '#7a5cd6', '#b48ead', '#c0caf5', '#94a3b8', '#8b93a7', '#6b7280',
  ]);
});

check('the suggestions are a short list of stored-shape colours', () => {
  assert.ok(
    SUGGESTED.length >= 16 && SUGGESTED.length <= 20,
    `${SUGGESTED.length} suggestions: a shortcut stops being one past twenty`,
  );
  for (const c of SUGGESTED) {
    // The shape a picker emits, so a suggestion is stored exactly as written.
    assert.equal(normalizeHex(c), c, `${c} is not lower-case #rrggbb`);
  }
});

check('every suggestion takes readable text', () => {
  // A suggestion fills a label chip, whose text is white or near-black by `darkText`. The
  // ink it picks has to reach 4.5:1 (WCAG AA for body text) on every suggestion.
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const poor = SUGGESTED.map((c) => {
    const ink = darkText(c) ? '#171717' : '#ffffff';
    const [hi, lo] = [lum(c), lum(ink)].sort((a, b) => b - a);
    return [c, (hi + 0.05) / (lo + 0.05)];
  }).filter(([, ratio]) => ratio < 4.5);
  assert.deepEqual(
    poor.map(([c, r]) => `${c} ${r.toFixed(2)}`),
    [],
    'these suggestions leave their text under 4.5:1',
  );
});

check('a colour outside every palette is accepted and kept', () => {
  // What keeps a stored value from being orphaned: the field and the vocabulary validate
  // the shape, never a list. `#123abc` is in none of the palettes above.
  const outside = '#123abc';
  for (const p of [AVATAR, COLLECTION, MACHINE, SUGGESTED]) assert.ok(!p.includes(outside));
  assert.equal(normalizeHex('123ABC'), outside, 'the field folds case and takes a bare hex');
  assert.equal(normalizeHex(' #123abc '), outside);
  for (const bad of ['', '#abc', '12345g', '#1234567', 'red']) {
    assert.equal(normalizeHex(bad), null, `the field emitted ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(acceptedVocab([{ label: 'x', color: outside }]), [
    { label: 'x', color: outside },
  ]);
  // And the server's validator is a shape check, not a palette: no hex list in its body.
  const rust = read('packages/rite-server/src/lib.rs');
  const body = rust.slice(rust.indexOf('fn accepted_color'), rust.indexOf('fn accepted_vocabulary'));
  assert.match(body, /hex\.len\(\) == 6/);
  assert.doesNotMatch(body, /#[0-9a-fA-F]{6}/, 'accepted_color now checks a palette');
});

check('the in-app picker round-trips every suggestion through HSV', () => {
  // The picker holds HSV and emits hex: a suggestion opened in it and left alone must
  // come back out byte for byte, or opening the picker would change a stored colour.
  for (const c of [...SUGGESTED, ...MACHINE, ...COLLECTION, ...AVATAR, '#123abc', '#ab12cd']) {
    const hsv = hexToHsv(c);
    assert.ok(hsv, `${c} did not parse`);
    assert.equal(hsvToHex(hsv), c, `${c} came back as ${hsvToHex(hsv)}`);
  }
  // Exact values on known colours, so a round trip that is wrong both ways cannot pass.
  assert.deepEqual(hexToHsv('#ff0000'), { h: 0, s: 1, v: 1 });
  assert.deepEqual(hexToHsv('#00ff00'), { h: 120, s: 1, v: 1 });
  assert.deepEqual(hexToHsv('#0000ff'), { h: 240, s: 1, v: 1 });
  assert.deepEqual(hexToHsv('#ff00ff'), { h: 300, s: 1, v: 1 });
  assert.equal(hsvToHex({ h: 60, s: 1, v: 1 }), '#ffff00');
  assert.equal(hsvToHex({ h: 180, s: 0.5, v: 0.5 }), '#408080');
  assert.equal(hsvToHex({ h: 360, s: 1, v: 1 }), '#ff0000', 'a full turn is red again');
});

check('a grey, black or white keeps the hue it was given', () => {
  // A grey has no hue of its own. Dragging the square to black and back must not snap the
  // strip to red, so the picker passes its hue in and gets it back.
  for (const c of ['#000000', '#ffffff', '#808080', '#868686']) {
    const hsv = hexToHsv(c, 217);
    assert.equal(hsv.h, 217, `${c} lost its hue`);
    assert.equal(hsv.s, 0, `${c} is not a grey`);
    assert.equal(hsvToHex(hsv), c);
  }
  assert.deepEqual(hexToHsv('#000000'), { h: 0, s: 0, v: 0 }, 'black divides by nothing');
  assert.deepEqual(hexToHsv('#ffffff'), { h: 0, s: 0, v: 1 });
  // Out-of-range input is clamped, never emitted as a fourth byte or a negative.
  assert.equal(hsvToHex({ h: -30, s: 2, v: 1.5 }), hsvToHex({ h: 330, s: 1, v: 1 }));
  for (const bad of ['', '#abc', 'ff0000', '#gg0000']) assert.equal(hexToHsv(bad), null, bad);
});

check('no native colour input is left in the application', () => {
  // The platform's picker ignores the theme: in the WebKitGTK shell it is the GTK dialog.
  const hits = [];
  const walk = (dir) => {
    for (const e of readdirSync(resolve(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (/\.tsx?$/.test(e.name) && /type=["']color["']/.test(read(rel))) hits.push(rel);
    }
  };
  walk('apps/desktop/src');
  assert.deepEqual(hits, [], 'these draw the system colour dialog again');
});

check('the terminal theme stays in the other layer', () => {
  // Rite themes in two layers, and a swatch names an object in the UI rather than a colour
  // the shell prints with. The application layer must not reach into the terminal's.
  // The file's own header names both layers on purpose, so only the code is read: a
  // comment that explains the boundary is not a crossing of it.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /ITheme|terminalPool/);
  assert.doesNotMatch(read('apps/desktop/src/utils/terminalPool.ts'), /theme\/swatches/);
});

console.log(`\n${passed} checks passed (${AVATAR.length} avatar, ${
  COLLECTION.length} collection, ${MACHINE.length} machine, ${SUGGESTED.length} suggested swatches)`);
