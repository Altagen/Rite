/**
 * Reading a live pane tree back into the plan that would rebuild it.
 *
 * Loads `apps/desktop/src/store/tabPlan.ts` directly: Node strips the types and that
 * module imports nothing at runtime, so this tests the shipped reader.
 *
 * WHY A CHECK AND NOT A BROWSER TEST. The thing that can go wrong is ORDER. `splitPane`
 * cuts an existing pane, so a step whose anchor is not on screen yet does nothing — and a
 * plan with its steps in the wrong order does not crash, it quietly opens fewer panes than
 * it named. In a browser that shows up as "three panes instead of four" with no indication
 * of which step was dropped; here the order is the assertion.
 *
 * The browser half — that a duplicated tab really opens, against the same machines — is
 * `e2e/tests/tab-menu.spec.ts`.
 */
import assert from 'node:assert/strict';
import { planFromTree } from '../apps/desktop/src/store/tabPlan.ts';
import {
  appendLayout,
  formatLayoutFile,
  layoutFromPlans,
  parseLayoutFile,
  planLayout,
} from '../apps/desktop/src/store/layoutsFormat.ts';

let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    console.log(`  FAIL ${name}\n       ${e.message.split('\n')[0]}`);
    failed++;
  }
};

let next = 0;
/** A terminal leaf holding a session on `machine`, or a local shell when absent. */
const leaf = (machine) => ({
  id: `p${++next}`,
  type: 'terminal',
  session: machine
    ? { id: `s${next}`, connectionId: `c${next}`, connectionName: machine }
    : { id: `s${next}`, connectionId: 'local', connectionName: 'Local Terminal (bash)' },
});
const split = (direction, ratio, a, b) => ({
  id: `x${++next}`,
  type: 'split',
  direction,
  ratio,
  children: [a, b],
});

console.log('\none pane:');

check('a single terminal is a plan with one pane and no cuts', () => {
  const plan = planFromTree(leaf('web-01'), 'work');
  assert.deepEqual(plan, {
    tab: 'work',
    panes: [{ machine: 'web-01', command: '' }],
    steps: [],
  });
});

check('a local shell names no machine', () => {
  // `machine` absent is what tells the opener "this computer". A local pane carrying its
  // display name as a machine would send the opener looking through the library for
  // "Local Terminal (bash)".
  const plan = planFromTree(leaf(), null);
  assert.deepEqual(plan.panes, [{ command: '' }]);
  assert.equal(plan.tab, null);
});

check('no command is carried over', () => {
  // A session's initial command already ran in the pane being duplicated. Replaying it
  // would re-run whatever it was — a deploy, an `rm`, a preset — and copying an
  // arrangement does not mean running it again.
  const node = leaf('web-01');
  node.session.initialCommand = 'sudo deploy --prod';
  assert.deepEqual(planFromTree(node, null).panes, [{ machine: 'web-01', command: '' }]);
});

console.log('\ntwo panes:');

check('one split is one cut, with its direction and ratio', () => {
  const plan = planFromTree(split('horizontal', 0.35, leaf('a'), leaf('b')), 'two');
  assert.deepEqual(plan.panes, [
    { machine: 'a', command: '' },
    { machine: 'b', command: '' },
  ]);
  // The ratio is the FIRST child's share, which is what `splitPane` takes — so it is
  // carried through unchanged rather than inverted.
  assert.deepEqual(plan.steps, [
    { pane: 1, anchor: 0, direction: 'horizontal', before: false, ratio: 0.35 },
  ]);
});

check('a vertical split says vertical', () => {
  const plan = planFromTree(split('vertical', 0.5, leaf('a'), leaf('b')), null);
  assert.equal(plan.steps[0].direction, 'vertical');
});

console.log('\nnesting, where the order matters:');

check('a nested split cuts the pane that holds its area', () => {
  // a | (b / c) — the right side is cut in two after it exists.
  const tree = split('horizontal', 0.5, leaf('a'), split('vertical', 0.6, leaf('b'), leaf('c')));
  const plan = planFromTree(tree, null);
  assert.deepEqual(
    plan.panes.map((p) => p.machine),
    ['a', 'b', 'c'],
  );
  assert.deepEqual(plan.steps, [
    { pane: 1, anchor: 0, direction: 'horizontal', before: false, ratio: 0.5 },
    // c is cut out of b's area, NOT out of a's: b holds the right half by then.
    { pane: 2, anchor: 1, direction: 'vertical', before: false, ratio: 0.6 },
  ]);
});

check('a split on the LEFT anchors to pane 0, which kept its place', () => {
  // (a / b) | c — the left side is cut, and pane 0 is still the pane holding it.
  const tree = split('horizontal', 0.5, split('vertical', 0.4, leaf('a'), leaf('b')), leaf('c'));
  const plan = planFromTree(tree, null);
  assert.deepEqual(
    plan.panes.map((p) => p.machine),
    ['a', 'c', 'b'],
  );
  assert.deepEqual(plan.steps, [
    { pane: 1, anchor: 0, direction: 'horizontal', before: false, ratio: 0.5 },
    { pane: 2, anchor: 0, direction: 'vertical', before: false, ratio: 0.4 },
  ]);
});

check('every step anchors to a pane an earlier step had already placed', () => {
  // THE invariant, and the reason this is a check and not a browser test: a step whose
  // anchor does not exist yet does nothing, and the tab silently opens fewer panes than
  // it named. Asserted on a four-level tree, both sides nested.
  const tree = split(
    'horizontal',
    0.5,
    split('vertical', 0.3, leaf('a'), split('horizontal', 0.7, leaf('b'), leaf('c'))),
    split('vertical', 0.5, leaf('d'), leaf('e')),
  );
  const plan = planFromTree(tree, null);
  assert.equal(plan.panes.length, 5);
  const placed = new Set([0]);
  for (const step of plan.steps) {
    assert.ok(
      placed.has(step.anchor),
      `step adding ${step.pane} anchors to unplaced ${step.anchor}`,
    );
    assert.ok(!placed.has(step.pane), `pane ${step.pane} is placed twice`);
    placed.add(step.pane);
  }
  // And every pane the plan names gets placed, which is the other half of the invariant.
  assert.equal(placed.size, plan.panes.length);
});

check('the deepest tree keeps every ratio, in its own step', () => {
  const tree = split(
    'horizontal',
    0.25,
    leaf('a'),
    split('vertical', 0.75, leaf('b'), split('horizontal', 0.4, leaf('c'), leaf('d'))),
  );
  const plan = planFromTree(tree, null);
  assert.deepEqual(
    plan.steps.map((s) => s.ratio),
    [0.25, 0.75, 0.4],
  );
});

/**
 * ONE MUTATION SURVIVES THIS FILE, and it is not a weak test.
 *
 * Swapping the two recursive calls — right subtree before left — reorders the cuts BETWEEN
 * two independent subtrees. Each subtree's steps still anchor inside itself, every anchor
 * is still placed before it is used, and the plan still rebuilds the same tree. Both
 * orders are correct, so there is nothing for an assertion to catch.
 *
 * It could be killed by pinning the exact step sequence of a two-sided nest. That would
 * freeze an arbitrary choice into the contract and fail on a refactor that is equally
 * right, which is worse than a surviving mutation that changes no behaviour. The contract
 * is the invariant above: every anchor placed before use, every pane placed exactly once,
 * and every pane the plan names placed at all.
 */

console.log('\nmixed targets:');

check('local and remote panes sit side by side', () => {
  const plan = planFromTree(split('horizontal', 0.5, leaf(), leaf('web-01')), 'mixed');
  assert.deepEqual(plan.panes, [{ command: '' }, { machine: 'web-01', command: '' }]);
});

check('a machine name is trimmed, since it is matched by name', () => {
  // The opener looks the name up in the library, and a stray space would turn a known
  // machine into a missing one — which opens a plain shell carrying a note instead.
  const node = leaf('  web-01  ');
  assert.deepEqual(planFromTree(node, null).panes, [{ machine: 'web-01', command: '' }]);
});

console.log('\nfiles panes (ADR 0034):');

const files = (side, startPath) => ({
  id: `p${++next}`,
  type: 'files',
  side,
  ...(startPath ? { startPath } : {}),
});

check('a files pane is planned as a files pane, on the same side', () => {
  // Until `kind` existed it was planned as a shell on that machine: the right place, the
  // wrong thing — duplicating a files tab opened terminals.
  const plan = planFromTree(
    split(
      'horizontal',
      0.5,
      files({ kind: 'local' }),
      files({ kind: 'remote', connectionId: 'c9', connectionName: ' web-01 ' }, '/var/log'),
    ),
    'files',
  );
  assert.deepEqual(plan.panes, [
    { kind: 'files', command: '' },
    { kind: 'files', command: '', machine: 'web-01', path: '/var/log' },
  ]);
});

check('a pane still waiting for its source is copied waiting', () => {
  assert.deepEqual(planFromTree(files({ kind: 'pick' }), null).panes, [
    { kind: 'files', command: '', pick: true },
  ]);
});

console.log('\nsaved as a layout (PlanOptions, layoutFromPlans):');

/** What a save passes: the library's names by id, nothing for a Quick SSH session. */
const library = { c1: 'web-01', c2: 'db-01' };
const saving = {
  machineOf: (id, header) => (id.startsWith('quick-') ? undefined : (library[id] ?? header)),
  headers: true,
};
const on = (id, header) => ({
  id: `p${++next}`,
  type: 'terminal',
  session: { id: `s${next}`, connectionId: id, connectionName: header },
});

check('a machine is named as the library names it, not by its header', () => {
  // A layout pane `name = "api"` on web-01 has the header "api": saving it as machine
  // "api" would relaunch as "not in the library".
  assert.deepEqual(planFromTree(on('c1', 'api'), null, saving).panes, [
    { machine: 'web-01', command: '', name: 'api' },
  ]);
});

check('a header that is the default is not carried', () => {
  assert.deepEqual(planFromTree(on('c1', 'web-01'), null, saving).panes, [
    { machine: 'web-01', command: '' },
  ]);
  assert.deepEqual(planFromTree(on('local', 'Local Terminal (zsh)'), null, saving).panes, [
    { command: '' },
  ]);
  assert.deepEqual(planFromTree(on('local', 'logs'), null, saving).panes, [
    { command: '', name: 'logs' },
  ]);
});

check('a Quick SSH pane is written as a plain shell, its header dropped', () => {
  assert.deepEqual(planFromTree(on('quick-s9', '⚡ Quick SSH'), null, saving).panes, [
    { command: '' },
  ]);
});

check('the typed command is never written', () => {
  const node = on('c2', 'db-01');
  node.session.initialCommand = 'psql -c "drop table x"';
  const layout = layoutFromPlans('x', [planFromTree(node, null, saving)]);
  assert.equal(formatLayoutFile([layout]).includes('psql'), false);
});

/** Tree → plan → layout → text → parse → plan: what a relaunch would open. */
const relaunch = (trees, name = 'saved') => {
  const plans = trees.map(([tab, tree]) => planFromTree(tree, tab, saving));
  const text = formatLayoutFile([layoutFromPlans(name, plans)]);
  const parsed = parseLayoutFile(text);
  assert.equal(parsed.error, null, `${parsed.error?.message}\n${text}`);
  assert.equal(parsed.layouts.length, 1);
  return { plans, again: planLayout(parsed.layouts[0]), text };
};

/** The same cuts, the same targets: names and ids aside, the plan that would open. */
const shape = (plan) => ({
  panes: plan.panes.map((p) => [p.kind ?? 'terminal', p.machine ?? null]),
  steps: plan.steps.map((s) => [s.pane, s.anchor, s.direction, s.before, s.ratio.toFixed(2)]),
});

check('a nested arrangement relaunches to the same cuts', () => {
  // (a / b) | c — the second cut anchors to pane 0, not to the previous pane: only `of`
  // can say that, so the anchor is named.
  const tree = split(
    'horizontal',
    0.3,
    split('vertical', 0.4, on('c1', 'web-01'), on('local', 'Local Terminal (zsh)')),
    on('c2', 'db-01'),
  );
  const { plans, again, text } = relaunch([['work', tree]]);
  assert.equal(again.length, 1);
  assert.deepEqual(shape(again[0]), shape(plans[0]));
  assert.match(text, /of = "web-01"/);
  assert.match(text, /size = "70%"/);
});

check('the four-level tree keeps every cut', () => {
  const tree = split(
    'horizontal',
    0.5,
    split(
      'vertical',
      0.3,
      on('local', 'Local Terminal (zsh)'),
      split('horizontal', 0.7, on('local', 'Local Terminal (zsh)'), on('c1', 'web-01')),
    ),
    split('vertical', 0.5, on('local', 'Local Terminal (zsh)'), on('c1', 'web-01')),
  );
  const { plans, again } = relaunch([[null, tree]]);
  assert.deepEqual(shape(again[0]), shape(plans[0]));
});

check('a share is a whole percentage inside 10–90', () => {
  const { text } = relaunch([[null, split('vertical', 0.951, on('c1', 'a'), on('c2', 'b'))]]);
  assert.match(text, /size = "10%"/);
});

check('a left or upper cut is written as one', () => {
  const plan = {
    tab: null,
    panes: [{ command: '' }, { command: '' }, { command: '' }],
    steps: [
      { pane: 1, anchor: 0, direction: 'horizontal', before: true, ratio: 0.25 },
      { pane: 2, anchor: 1, direction: 'vertical', before: true, ratio: 0.6 },
    ],
  };
  const layout = layoutFromPlans('x', [plan]);
  assert.deepEqual(
    layout.panes.map((p) => [p.split, p.size]),
    [
      [undefined, undefined],
      ['left', 0.25],
      ['up', 0.6],
    ],
  );
});

check('every tab is its own tab, named apart', () => {
  const { again, text } = relaunch([
    ['work', split('horizontal', 0.5, on('c1', 'web-01'), on('c2', 'db-01'))],
    ['work', on('local', 'Local Terminal (zsh)')],
    [null, on('c2', 'db-01')],
  ]);
  assert.deepEqual(
    again.map((p) => [p.tab, p.panes.length]),
    [
      ['work', 2],
      ['work 2', 1],
      ['Tab 3', 1],
    ],
  );
  assert.equal((text.match(/tab = /g) ?? []).length, 3);
});

check('one tab is not named: it opens under the layout name', () => {
  const { again, text } = relaunch([['work', on('c1', 'web-01')]]);
  assert.equal(again[0].tab, null);
  assert.equal(text.includes('tab ='), false);
});

check('two anchors on the same machine get distinct names', () => {
  // web-01 | web-01, each then cut: both anchors would be "web-01".
  const tree = split(
    'horizontal',
    0.5,
    split('vertical', 0.5, on('c1', 'web-01'), on('local', 'Local Terminal (zsh)')),
    split('vertical', 0.5, on('c1', 'web-01'), on('local', 'Local Terminal (zsh)')),
  );
  const { plans, again, text } = relaunch([[null, tree]]);
  assert.deepEqual(shape(again[0]), shape(plans[0]));
  assert.match(text, /name = "web-01"/);
  assert.match(text, /name = "web-01 2"/);
});

check('appending leaves the document above it as typed', () => {
  const doc = '# mine\n[[preset]]\nname = "Logs"\ncommand = "journalctl -f"\n\n';
  const out = appendLayout(
    doc,
    layoutFromPlans('new', [planFromTree(on('c1', 'web-01'), null, saving)]),
  );
  assert.ok(
    out.startsWith('# mine\n[[preset]]\nname = "Logs"\ncommand = "journalctl -f"\n\n[[layout]]'),
  );
  const parsed = parseLayoutFile(out);
  assert.equal(parsed.error, null);
  assert.deepEqual(
    parsed.presets.map((p) => p.name),
    ['Logs'],
  );
  assert.deepEqual(
    parsed.layouts.map((l) => l.name),
    ['new'],
  );
});

check('an empty document keeps the presets it was showing', () => {
  const keep = [{ id: 'sp-load', name: 'Load', command: 'top' }];
  const out = appendLayout(
    '',
    layoutFromPlans('new', [planFromTree(on('c1', 'web-01'), null, saving)]),
    keep,
  );
  const parsed = parseLayoutFile(out);
  assert.equal(parsed.error, null);
  assert.deepEqual(
    parsed.presets.map((p) => p.name),
    ['Load'],
  );
  assert.deepEqual(
    parsed.layouts.map((l) => l.name),
    ['new'],
  );
});

console.log();
if (failed) {
  console.log(`❌ ${failed} failed`);
  process.exit(1);
}
console.log('✅ a live tree reads back into a plan that rebuilds it');
