// Unit gate for the pane tree (apps/desktop/src/utils/paneTree.ts).
//
// The split-pane layout had no tests. Playwright exercises terminals *inside*
// panes — "a container action opens a terminal pane", "a snippet runs in the
// focused pane" — but never the tree operations themselves: splitting, closing,
// collapsing, focusing, detaching, reorganising. That is the logic a refactor
// breaks silently, and pane kinds (SFTP, agents) are a refactor of exactly this
// file, so it got locked down first.
//
// The last group goes further than regression: it feeds the tree a leaf of a kind
// paneTree has never heard of, which is what an SFTP or agent pane will be to it.
// Those checks are what `isLeaf()` is for, and every one of them fails if a single
// traversal goes back to asking `type === 'terminal'`.
//
// No test framework is involved, and none is needed. Node strips TypeScript types
// natively, and paneTree.ts imports *only* types — so those imports are erased and
// the real module loads as-is. This tests the shipped code, not a reimplementation
// of it, which is what separates this from the parity checks next to it.
//
// Run from the repo root: `node e2e/pane-tree-check.mjs`
import assert from 'node:assert/strict';
import {
  isLeaf,
  createTerminalPane,
  createSplitPane,
  findPaneById,
  findParent,
  splitPane,
  closePane,
  setFocusedPane,
  getFocusedPane,
  getFirstLeafPane,
  getAllSessions,
  getSessionsInPane,
  getAllPanes,
  updateSplitRatio,
  updateSession,
  extractPane,
  reorganizePane,
  paneInDirection,
  zoomedLeaf,
  swapPanes,
  paneSlot,
  insertAtSlot,
  mapLeaves,
} from '../apps/desktop/src/utils/paneTree.ts';
import { calculateDropZone } from '../apps/desktop/src/utils/dropZone.ts';

const session = (name) => ({ id: `s-${name}`, connectionId: `c-${name}`, connectionName: name });
const leafIds = (tree) => getAllPanes(tree).map((p) => p.id);
const names = (tree) => getAllSessions(tree).map((s) => s.connectionName);

let failures = 0;
const check = (what, fn) => {
  try {
    fn();
    console.log(`  PASS  ${what}`);
  } catch (e) {
    failures += 1;
    console.log(`  FAIL  ${what}`);
    console.log(`        ${e.message.split('\n')[0]}`);
  }
};

console.log('pane tree (the real module, types stripped):');

check('a fresh pane is a focused terminal leaf carrying its session', () => {
  const p = createTerminalPane(session('one'), true);
  assert.equal(p.type, 'terminal');
  assert.equal(p.isFocused, true);
  assert.equal(p.session.connectionName, 'one');
  assert.match(p.id, /^[0-9a-f-]{36}$/);
});

check('splitting a lone pane produces a split holding both, the new one focused', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  assert.equal(tree.type, 'split');
  assert.equal(tree.direction, 'horizontal');
  assert.equal(tree.ratio, 0.5);
  assert.deepEqual(names(tree), ['a', 'b']);
  // The pane that was split keeps its place and loses focus; the arrival takes it.
  assert.equal(getFocusedPane(tree).session.connectionName, 'b');
});

check('splitting a nested pane leaves its siblings untouched', () => {
  const a = createTerminalPane(session('a'), true);
  let tree = splitPane(a, a.id, 'horizontal', session('b'));
  const b = getAllPanes(tree).find((p) => p.session.connectionName === 'b');
  tree = splitPane(tree, b.id, 'vertical', session('c'));
  assert.deepEqual(names(tree), ['a', 'b', 'c']);
  // 'a' is still the left child of the root; only b's slot became a split.
  assert.equal(tree.children[0].type, 'terminal');
  assert.equal(tree.children[1].type, 'split');
  assert.equal(tree.children[1].direction, 'vertical');
});

check('closing the only pane empties the tree', () => {
  const a = createTerminalPane(session('a'), true);
  assert.equal(closePane(a, a.id), null);
});

check('closing one side of a split collapses it to the survivor', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  const [left, right] = tree.children;
  const afterLeft = closePane(tree, left.id);
  assert.equal(afterLeft.type, 'terminal');
  assert.equal(afterLeft.id, right.id, 'closing the left child must promote the right one');
  const afterRight = closePane(tree, right.id);
  assert.equal(afterRight.id, left.id, 'and vice versa');
});

check('closing a nested pane collapses only its own split', () => {
  const a = createTerminalPane(session('a'), true);
  let tree = splitPane(a, a.id, 'horizontal', session('b'));
  const b = getAllPanes(tree).find((p) => p.session.connectionName === 'b');
  tree = splitPane(tree, b.id, 'vertical', session('c'));
  const c = getAllPanes(tree).find((p) => p.session.connectionName === 'c');
  const after = closePane(tree, c.id);
  assert.equal(after.type, 'split', 'the outer split survives');
  assert.deepEqual(names(after), ['a', 'b']);
  assert.equal(after.children[1].type, 'terminal', "b's slot is a leaf again");
});

check('closing an id that is not in the tree changes nothing', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  assert.deepEqual(leafIds(closePane(tree, 'no-such-pane')), leafIds(tree));
});

check('focus is exclusive — setting it anywhere clears it everywhere else', () => {
  const a = createTerminalPane(session('a'), true);
  let tree = splitPane(a, a.id, 'horizontal', session('b'));
  const [left, right] = tree.children;
  tree = setFocusedPane(tree, left.id);
  assert.equal(getFocusedPane(tree).id, left.id);
  assert.equal(getAllPanes(tree).filter((p) => p.isFocused).length, 1);
  tree = setFocusedPane(tree, right.id);
  assert.equal(getFocusedPane(tree).id, right.id);
  assert.equal(getAllPanes(tree).filter((p) => p.isFocused).length, 1);
});

check('focusing nothing leaves no pane focused', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = setFocusedPane(splitPane(a, a.id, 'horizontal', session('b')), 'absent');
  assert.equal(getFocusedPane(tree), null);
});

check('lookups: by id, by parent, first leaf', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  const [left] = tree.children;
  assert.equal(findPaneById(tree, left.id).id, left.id);
  assert.equal(findPaneById(tree, tree.id).type, 'split', 'the split itself is findable');
  assert.equal(findPaneById(tree, 'absent'), null);
  assert.equal(findParent(tree, left.id).id, tree.id);
  assert.equal(findParent(tree, tree.id), null, 'the root has no parent');
  // Structural, despite the name: it returns the first leaf in traversal order.
  assert.equal(getFirstLeafPane(tree).id, left.id);
});

check('sessions can be collected for the whole tree or one pane', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  const [left] = tree.children;
  assert.deepEqual(names(tree), ['a', 'b']);
  assert.deepEqual(
    getSessionsInPane(tree, left.id).map((s) => s.connectionName),
    ['a'],
  );
  assert.deepEqual(
    getSessionsInPane(tree, tree.id).map((s) => s.connectionName),
    ['a', 'b'],
    'asking a split returns every session beneath it — this drives close-tab cleanup',
  );
});

check('a split ratio is updated in place, and only the named split', () => {
  const a = createTerminalPane(session('a'), true);
  let tree = splitPane(a, a.id, 'horizontal', session('b'));
  const outerId = tree.id;
  const b = getAllPanes(tree).find((p) => p.session.connectionName === 'b');
  tree = splitPane(tree, b.id, 'vertical', session('c'));
  const innerId = tree.children[1].id;
  tree = updateSplitRatio(tree, innerId, 0.8);
  assert.equal(tree.id, outerId);
  assert.equal(tree.ratio, 0.5, 'the outer split is untouched');
  assert.equal(tree.children[1].ratio, 0.8);
});

check('a session is updated by id, leaving the others alone', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  const next = updateSession(tree, 's-a', (s) => ({ ...s, connectionName: 'renamed' }));
  assert.deepEqual(names(next), ['renamed', 'b']);
});

check('extracting a pane yields it and the tree without it', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  const [left, right] = tree.children;
  const { extractedPane, remainingTree } = extractPane(tree, right.id);
  assert.equal(extractedPane.id, right.id);
  assert.equal(remainingTree.type, 'terminal');
  assert.equal(remainingTree.id, left.id);
});

check('extracting the only pane leaves nothing behind', () => {
  const a = createTerminalPane(session('a'), true);
  const { extractedPane, remainingTree } = extractPane(a, a.id);
  assert.equal(extractedPane.id, a.id);
  assert.equal(remainingTree, null);
});

check('extracting an absent pane reports nothing and keeps the tree', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  const { extractedPane, remainingTree } = extractPane(tree, 'absent');
  assert.equal(extractedPane, null);
  assert.deepEqual(leafIds(remainingTree), leafIds(tree));
});

check('reorganising decides direction and order from the drop position', () => {
  const build = () => {
    const a = createTerminalPane(session('a'), true);
    let t = splitPane(a, a.id, 'horizontal', session('b'));
    const b = getAllPanes(t).find((p) => p.session.connectionName === 'b');
    return { tree: splitPane(t, b.id, 'vertical', session('c')), bId: b.id };
  };

  // Dropping 'c' to the left of 'a': horizontal split, source first.
  let { tree } = build();
  let aPane = getAllPanes(tree).find((p) => p.session.connectionName === 'a');
  let cPane = getAllPanes(tree).find((p) => p.session.connectionName === 'c');
  let out = reorganizePane(tree, cPane.id, aPane.id, 'left');
  let placed = findPaneById(out, out.children[0].id);
  assert.equal(out.children[0].type, 'split');
  assert.equal(out.children[0].direction, 'horizontal');
  assert.deepEqual(
    getAllSessions(out.children[0]).map((s) => s.connectionName),
    ['c', 'a'],
  );

  // Dropping it below instead: vertical split, source second.
  ({ tree } = build());
  aPane = getAllPanes(tree).find((p) => p.session.connectionName === 'a');
  cPane = getAllPanes(tree).find((p) => p.session.connectionName === 'c');
  out = reorganizePane(tree, cPane.id, aPane.id, 'bottom');
  assert.equal(out.children[0].direction, 'vertical');
  assert.deepEqual(
    getAllSessions(out.children[0]).map((s) => s.connectionName),
    ['a', 'c'],
  );

  // Every pane survives a move — a reorganise must never drop one.
  assert.equal(getAllPanes(out).length, 3);
  void placed;
});

check('reorganising onto itself is a no-op', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  const [left] = tree.children;
  assert.equal(reorganizePane(tree, left.id, left.id, 'left'), tree);
});

check('an empty tree is handled by every reader without throwing', () => {
  assert.equal(findPaneById(null, 'x'), null);
  assert.equal(findParent(null, 'x'), null);
  assert.equal(closePane(null, 'x'), null);
  assert.equal(setFocusedPane(null, 'x'), null);
  assert.equal(getFocusedPane(null), null);
  assert.equal(getFirstLeafPane(null), null);
  assert.deepEqual(getAllSessions(null), []);
  assert.deepEqual(getAllPanes(null), []);
  assert.deepEqual(getSessionsInPane(null, 'x'), []);
  assert.equal(updateSplitRatio(null, 'x', 0.5), null);
  assert.equal(splitPane(null, 'x', 'horizontal', session('a')), null);
});

check('createSplitPane keeps the direction, ratio and child order it is given', () => {
  const a = createTerminalPane(session('a'));
  const b = createTerminalPane(session('b'));
  const s = createSplitPane('vertical', a, b, 0.25);
  assert.equal(s.type, 'split');
  assert.equal(s.direction, 'vertical');
  assert.equal(s.ratio, 0.25);
  assert.deepEqual(names(s), ['a', 'b']);
});

// Pane kinds: the tree has to carry a leaf it knows nothing about.
//
// `mockLeaf` is a leaf of a kind paneTree has never heard of — which is exactly what
// an SFTP or agent pane will be to it. These checks are the reason the structural
// tests in paneTree moved from `type === 'terminal'` to `isLeaf()`: every one of them
// fails against the old file, because a pane that was not a terminal was not a pane.
const mockLeaf = (name) => ({ id: `m-${name}`, type: 'sftp', isFocused: false });

check('isLeaf answers about shape, not about kind', () => {
  assert.equal(isLeaf(createTerminalPane(session('a'))), true);
  assert.equal(isLeaf(mockLeaf('a')), true);
  assert.equal(
    isLeaf(createSplitPane('horizontal', createTerminalPane(session('a')), mockLeaf('b'))),
    false,
  );
});

check('a leaf of an unknown kind is a leaf to every traversal', () => {
  const t = createTerminalPane(session('a'), true);
  const m = mockLeaf('b');
  const tree = createSplitPane('horizontal', t, m);

  assert.deepEqual(leafIds(tree), [t.id, m.id]);
  assert.equal(getFirstLeafPane(tree).id, t.id);
  assert.equal(findPaneById(tree, m.id).id, m.id);
  assert.equal(findParent(tree, m.id).id, tree.id);
  assert.equal(findParent(m, 'anything'), null);
});

check('focus moves onto an unknown kind and off the terminal', () => {
  const t = createTerminalPane(session('a'), true);
  const tree = setFocusedPane(createSplitPane('horizontal', t, mockLeaf('b')), 'm-b');

  assert.equal(getFocusedPane(tree).id, 'm-b');
  assert.equal(getAllPanes(tree).filter((p) => p.isFocused).length, 1);
  assert.equal(getAllPanes(tree).find((p) => p.id === t.id).isFocused, false);
});

check('closing a terminal collapses the split onto the unknown kind', () => {
  const t = createTerminalPane(session('a'), true);
  const m = mockLeaf('b');
  const tree = createSplitPane('horizontal', t, m);

  const left = closePane(tree, m.id);
  assert.equal(left.id, t.id);

  const right = closePane(tree, t.id);
  assert.equal(right.id, m.id);
  assert.equal(closePane(m, m.id), null);
});

check('an unknown kind splits, detaches and reorganises like any pane', () => {
  const m = mockLeaf('a');
  const split = splitPane(m, m.id, 'vertical', session('b'));
  assert.equal(split.type, 'split');
  assert.equal(split.children[0].id, m.id);
  assert.equal(split.children[0].isFocused, false);
  assert.equal(split.children[1].type, 'terminal');

  const { extractedPane, remainingTree } = extractPane(split, m.id);
  assert.equal(extractedPane.id, m.id);
  assert.equal(remainingTree.type, 'terminal');

  const t = createTerminalPane(session('c'), true);
  const pair = createSplitPane('horizontal', t, mockLeaf('d'));
  const moved = reorganizePane(pair, 'm-d', t.id, 'top');
  assert.equal(moved.direction, 'vertical');
  assert.deepEqual(leafIds(moved), ['m-d', t.id]);
});

check('the session helpers pass over a leaf that holds no session', () => {
  const t = createTerminalPane(session('a'), true);
  const m = mockLeaf('b');
  const tree = createSplitPane('horizontal', t, m);

  assert.deepEqual(names(tree), ['a']);
  assert.deepEqual(getSessionsInPane(tree, m.id), []);
  assert.deepEqual(
    getSessionsInPane(tree, t.id).map((s) => s.connectionName),
    ['a'],
  );

  const renamed = updateSession(tree, 's-a', (s) => ({ ...s, connectionName: 'renamed' }));
  assert.deepEqual(names(renamed), ['renamed']);
  assert.deepEqual(renamed.children[1], m);
  assert.equal(
    updateSession(m, 's-a', () => {
      throw new Error('must not be called');
    }),
    m,
  );
});

// A kind that holds a session, which `mockLeaf` above deliberately does not. The agent
// pane is the first one, and it is the case the old code got wrong: the traversals asked
// `type === 'terminal'`, which still compiled and answered "no session" for a pane that
// holds a live SSH channel.
const agentLeaf = (name) => ({
  id: `a-${name}`,
  type: 'agent',
  isFocused: false,
  session: session(name),
  agent: {
    toolId: 'claude',
    toolName: 'Claude Code',
    conversationId: `uuid-${name}`,
    project: `acme/${name}`,
    cwd: `/srv/${name}`,
  },
});

check('a leaf of another kind that holds a session is counted with the terminals', () => {
  // WHAT THIS CATCHES, said plainly because it already happened: closing a tab asks for
  // confirmation only when it holds more than one session, and `getAllSessions` is what
  // counts them. An agent pane that counted as zero meant a tab holding an agent and a
  // terminal reported one, skipped the confirmation, and closed a running conversation
  // on a single click.
  const t = createTerminalPane(session('a'), true);
  const g = agentLeaf('b');
  const tree = createSplitPane('horizontal', t, g);

  assert.deepEqual(names(tree), ['a', 'b']);
  assert.deepEqual(
    getSessionsInPane(tree, g.id).map((s) => s.connectionName),
    ['b'],
  );
});

check('and it is updated like one, whatever the kind', () => {
  // A reconnect, an exit status and a note are facts about the session, not about the
  // kind of pane it is shown in — so an agent pane's session has them too.
  const tree = createSplitPane('horizontal', createTerminalPane(session('a')), agentLeaf('b'));
  const renamed = updateSession(tree, 's-b', (s) => ({ ...s, connectionName: 'renamed' }));

  assert.deepEqual(names(renamed), ['a', 'renamed']);
  // Everything the pane is stays untouched — only its session changed.
  assert.deepEqual(renamed.children[1].agent, tree.children[1].agent);
  assert.equal(renamed.children[1].type, 'agent');
});

check('extracting a split container is refused — only a leaf detaches', () => {
  // extractPane promises a leaf: the caller opens a new tab from it, and a container
  // handed over instead would be nested as if it were content. The guard is on both
  // children, so both sides are checked here — a mutation that drops either one
  // passed this file until this check existed.
  const a = createTerminalPane(session('a'), true);
  const withB = splitPane(a, a.id, 'horizontal', session('b'));
  const [, b] = withB.children;

  const splitOnTheLeft = splitPane(withB, a.id, 'vertical', session('c'));
  const left = extractPane(splitOnTheLeft, splitOnTheLeft.children[0].id);
  assert.equal(left.extractedPane, null);
  assert.equal(left.remainingTree, splitOnTheLeft);

  const splitOnTheRight = splitPane(withB, b.id, 'vertical', session('d'));
  const right = extractPane(splitOnTheRight, splitOnTheRight.children[1].id);
  assert.equal(right.extractedPane, null);
  assert.equal(right.remainingTree, splitOnTheRight);
});

check('closing a split by its id: a child collapses, the root does not', () => {
  // This asymmetry is pre-existing and deliberately left alone here, because PR 2 is a
  // refactor and this is a behaviour question. `closePane` tests a child's id without
  // asking whether it is a leaf, so naming a child split removes its whole subtree;
  // the root is only matched by the leaf guard, so naming the root does nothing.
  //
  // Nothing reaches either case today — close buttons live on leaves — and which of
  // the two is right belongs with the pane-kind registry, where disposing a pane's
  // contents gets an owner. Pinned so that answering it has to be deliberate.
  const a = createTerminalPane(session('a'), true);
  const withB = splitPane(a, a.id, 'horizontal', session('b'));
  const tree = splitPane(withB, a.id, 'vertical', session('c'));

  assert.deepEqual(names(tree), ['a', 'c', 'b']);
  assert.deepEqual(names(closePane(tree, tree.children[0].id)), ['b']);
  assert.deepEqual(leafIds(closePane(tree, tree.id)), leafIds(tree));
});

// ── Moving focus by direction (pane.focusLeft/Right/Up/Down) ──────────────────────
const leaf = (name) => createTerminalPane(session(name));
const toward = (tree, from, dir) => {
  const id = getAllPanes(tree).find((p) => p.session.connectionName === from).id;
  return paneInDirection(tree, id, dir)?.session.connectionName ?? null;
};

check('side by side: right goes right, left comes back, the edges go nowhere', () => {
  const tree = createSplitPane('horizontal', leaf('a'), leaf('b'));
  assert.equal(toward(tree, 'a', 'right'), 'b');
  assert.equal(toward(tree, 'b', 'left'), 'a');
  assert.equal(toward(tree, 'a', 'left'), null);
  assert.equal(toward(tree, 'b', 'right'), null);
  assert.equal(toward(tree, 'a', 'up'), null);
  assert.equal(toward(tree, 'a', 'down'), null);
});

check('stacked: down goes down, up comes back', () => {
  const tree = createSplitPane('vertical', leaf('top'), leaf('bottom'));
  assert.equal(toward(tree, 'top', 'down'), 'bottom');
  assert.equal(toward(tree, 'bottom', 'up'), 'top');
  assert.equal(toward(tree, 'top', 'right'), null);
});

check('a 2x2 grid built as two columns crosses subtrees, which a sibling walk cannot', () => {
  // Columns first: the top-right pane is not top-left's sibling, it is its cousin.
  const tree = createSplitPane(
    'horizontal',
    createSplitPane('vertical', leaf('tl'), leaf('bl')),
    createSplitPane('vertical', leaf('tr'), leaf('br')),
  );
  assert.equal(toward(tree, 'tl', 'right'), 'tr');
  assert.equal(toward(tree, 'bl', 'right'), 'br');
  assert.equal(toward(tree, 'tr', 'left'), 'tl');
  assert.equal(toward(tree, 'br', 'up'), 'tr');
  assert.equal(toward(tree, 'tl', 'down'), 'bl');
});

check('from a tall pane, the neighbour level with its middle wins', () => {
  // a | (b over c), with b taking 70%: a's middle (0.5) is inside b.
  const tree = createSplitPane(
    'horizontal',
    leaf('a'),
    createSplitPane('vertical', leaf('b'), leaf('c'), 0.7),
  );
  assert.equal(toward(tree, 'a', 'right'), 'b');
  // With b at 30%, the middle is in c.
  const other = createSplitPane(
    'horizontal',
    leaf('a'),
    createSplitPane('vertical', leaf('b'), leaf('c'), 0.3),
  );
  assert.equal(toward(other, 'a', 'right'), 'c');
  // And both come back to a.
  assert.equal(toward(tree, 'c', 'left'), 'a');
  assert.equal(toward(other, 'b', 'left'), 'a');
});

check('straight across beats a bigger neighbour beside the line', () => {
  // a | (b 45% over (c 10% over d)): a's middle (0.5) falls in the thin c, while b
  // shares more of a's edge. Straight across wins, so the arrow goes where the eye does.
  const tree = createSplitPane(
    'horizontal',
    leaf('a'),
    createSplitPane(
      'vertical',
      leaf('b'),
      createSplitPane('vertical', leaf('c'), leaf('d'), 0.1 / 0.55),
      0.45,
    ),
  );
  assert.equal(toward(tree, 'a', 'right'), 'c');
});

check('a pane meeting this one only at a corner is never the answer', () => {
  // (a over b) | (c over d), all halves: d touches a's right edge only at a's corner.
  const tree = createSplitPane(
    'horizontal',
    createSplitPane('vertical', leaf('a'), leaf('b')),
    createSplitPane('vertical', leaf('c'), leaf('d')),
  );
  assert.equal(toward(tree, 'a', 'right'), 'c');
  assert.equal(toward(tree, 'b', 'right'), 'd');
  assert.equal(toward(tree, 'd', 'left'), 'b');
});

check('a tie on both counts goes to the leftmost or topmost pane', () => {
  // (a1 | a2) over b: b's middle sits exactly on the a1/a2 border and both share as much
  // of b's top edge. Without a fixed rule the answer would hang on the tree's order.
  const tree = createSplitPane(
    'vertical',
    createSplitPane('horizontal', leaf('a1'), leaf('a2')),
    leaf('b'),
  );
  assert.equal(toward(tree, 'b', 'up'), 'a1');
  // The same tie sideways: (c1 over c2) right of e goes to the top one.
  const side = createSplitPane(
    'horizontal',
    leaf('e'),
    createSplitPane('vertical', leaf('c1'), leaf('c2')),
  );
  assert.equal(toward(side, 'e', 'right'), 'c1');
});

check('an unknown pane, an empty tree and a lone pane all answer null', () => {
  const lone = leaf('only');
  assert.equal(paneInDirection(null, 'x', 'left'), null);
  assert.equal(paneInDirection(lone, 'nope', 'left'), null);
  assert.equal(paneInDirection(lone, lone.id, 'right'), null);
});

console.log('\nzoom (the pane a tab shows alone):');

check('a zoom on a leaf of a split names that leaf', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  const b = getAllPanes(tree)[1];
  assert.equal(zoomedLeaf(tree, b.id), b);
  assert.equal(zoomedLeaf(tree, a.id).session.connectionName, 'a');
});

check('no zoom, a stale id, a split id and a lone pane all read as the whole layout', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  assert.equal(zoomedLeaf(tree, undefined), null);
  assert.equal(zoomedLeaf(tree, 'closed-long-ago'), null);
  assert.equal(zoomedLeaf(tree, tree.id), null, 'a split is not a pane to show alone');
  // Its last neighbour closed: a lone pane is the layout, so the zoom is simply over.
  assert.equal(zoomedLeaf(closePane(tree, getAllPanes(tree)[1].id), a.id), null);
  assert.equal(zoomedLeaf(null, a.id), null);
});

console.log('\nswap (two panes trade places):');

check('two leaves trade places; the splits, ratios and sessions stay as they were', () => {
  // a | (b over c), at 0.3 and 0.7.
  const tree = createSplitPane(
    'horizontal',
    leaf('a'),
    createSplitPane('vertical', leaf('b'), leaf('c'), 0.7),
    0.3,
  );
  const [a, b, c] = getAllPanes(tree);
  const swapped = swapPanes(tree, a.id, c.id);
  assert.deepEqual(names(swapped), ['c', 'b', 'a']);
  // The same nodes, not copies: a node is its session, and nothing reopens.
  assert.equal(swapped.children[0], c);
  assert.equal(swapped.children[1].children[1], a);
  assert.equal(swapped.id, tree.id);
  assert.equal(swapped.ratio, 0.3);
  assert.equal(swapped.children[1].id, tree.children[1].id);
  assert.equal(swapped.children[1].ratio, 0.7);
  // Twice is nothing.
  assert.deepEqual(names(swapPanes(swapped, a.id, c.id)), ['a', 'b', 'c']);
  // Siblings swap too.
  assert.deepEqual(names(swapPanes(tree, b.id, c.id)), ['a', 'c', 'b']);
});

check('focus travels with the pane that had it', () => {
  const a = createTerminalPane(session('a'), true);
  const tree = splitPane(a, a.id, 'horizontal', session('b'));
  const [left, right] = getAllPanes(tree);
  const swapped = swapPanes(tree, left.id, right.id);
  assert.equal(getFocusedPane(swapped).session.connectionName, 'b');
  assert.equal(swapped.children[0], getFocusedPane(swapped));
});

check('a pane with itself, an unknown id or a split id leaves the tree as it was', () => {
  const tree = createSplitPane(
    'horizontal',
    leaf('a'),
    createSplitPane('vertical', leaf('b'), leaf('c')),
  );
  const [a] = getAllPanes(tree);
  assert.equal(swapPanes(tree, a.id, a.id), tree);
  assert.equal(swapPanes(tree, a.id, 'nope'), tree);
  assert.equal(swapPanes(tree, a.id, tree.children[1].id), tree);
  assert.equal(swapPanes(null, a.id, 'x'), null);
});

console.log('\nreopen (a closed pane goes back where it was):');

/** The tree's shape and shares, by name, for comparing a tree with its rebuilt self. */
const shape = (node) =>
  isLeaf(node)
    ? node.session.connectionName
    : { d: node.direction, r: node.ratio, c: node.children.map(shape) };

check('closing any leaf and putting it back at its slot rebuilds the same layout', () => {
  // (a | b) over (c | (d over e)), each split at its own share.
  const tree = createSplitPane(
    'vertical',
    createSplitPane('horizontal', leaf('a'), leaf('b'), 0.3),
    createSplitPane(
      'horizontal',
      leaf('c'),
      createSplitPane('vertical', leaf('d'), leaf('e'), 0.8),
      0.6,
    ),
    0.4,
  );
  for (const gone of getAllPanes(tree)) {
    const slot = paneSlot(tree, gone.id);
    const closed = closePane(tree, gone.id);
    const back = insertAtSlot(closed, slot, gone);
    assert.deepEqual(
      shape(back),
      shape(tree),
      `${gone.session.connectionName} came back elsewhere`,
    );
  }
});

check('closes undone newest first rebuild the layout, even when one anchored the other', () => {
  // a | (b over c). Close a (its anchor is the b/c split), then c (its anchor is b): the
  // b/c split is gone by then, so a's anchor only exists again once c is back under it.
  const tree = createSplitPane(
    'horizontal',
    leaf('a'),
    createSplitPane('vertical', leaf('b'), leaf('c'), 0.7),
    0.3,
  );
  const [a, , c] = getAllPanes(tree);
  const slotA = paneSlot(tree, a.id);
  const afterA = closePane(tree, a.id);
  const slotC = paneSlot(afterA, c.id);
  const afterC = closePane(afterA, c.id);
  const backC = insertAtSlot(afterC, slotC, c);
  const backA = insertAtSlot(backC, slotA, a);
  assert.deepEqual(shape(backA), shape(tree));
  assert.equal(backA.id, tree.id);
  assert.equal(backA.children[1].id, tree.children[1].id);
});

check('a slot whose old split id is taken mints a new one rather than share it', () => {
  const tree = createSplitPane('horizontal', leaf('a'), leaf('b'));
  const [a, b] = getAllPanes(tree);
  const slot = { ...paneSlot(tree, b.id), parentId: tree.id };
  // The root still holds that id: b goes back beside a under a fresh one.
  const back = insertAtSlot(tree, { ...slot, anchorId: a.id }, leaf('z'));
  const ids = [];
  const walk = (n) => (ids.push(n.id), isLeaf(n) || n.children.forEach(walk));
  walk(back);
  assert.equal(new Set(ids).size, ids.length, 'two nodes share an id');
});

check('the anchor can be a whole group: a pane closed beside a split comes back beside it', () => {
  // a | (b over c): a's neighbour is the split, and that is what takes its place.
  const tree = createSplitPane(
    'horizontal',
    leaf('a'),
    createSplitPane('vertical', leaf('b'), leaf('c')),
    0.25,
  );
  const a = getAllPanes(tree)[0];
  const slot = paneSlot(tree, a.id);
  assert.deepEqual(
    { anchor: slot.anchorId, before: slot.before, ratio: slot.ratio, d: slot.direction },
    { anchor: tree.children[1].id, before: true, ratio: 0.25, d: 'horizontal' },
  );
});

check('a lone pane has no slot, and a slot whose anchor left changes nothing', () => {
  const a = leaf('a');
  assert.equal(paneSlot(a, a.id), null);
  const tree = splitPane(
    createTerminalPane(session('x'), true),
    'nope',
    'horizontal',
    session('y'),
  );
  const slot = {
    anchorId: 'gone',
    parentId: 'p',
    direction: 'horizontal',
    before: false,
    ratio: 0.5,
  };
  assert.equal(insertAtSlot(tree, slot, leaf('z')), tree);
  assert.equal(insertAtSlot(null, slot, leaf('z')), null);
});

check('mapLeaves rewrites every leaf and keeps every split', () => {
  const tree = createSplitPane(
    'horizontal',
    leaf('a'),
    createSplitPane('vertical', leaf('b'), leaf('c'), 0.7),
  );
  const upper = mapLeaves(tree, (l) => ({
    ...l,
    session: { ...l.session, connectionName: l.session.connectionName.toUpperCase() },
  }));
  assert.deepEqual(names(upper), ['A', 'B', 'C']);
  assert.equal(upper.children[1].id, tree.children[1].id);
  assert.equal(upper.children[1].ratio, 0.7);
  assert.equal(
    mapLeaves(null, (l) => l),
    null,
  );
});

console.log('\ndrop zones (where a dragged pane lands):');

check('the middle of a pane swaps; near an edge cuts it on that side', () => {
  assert.equal(calculateDropZone(50, 50, 100, 100), 'center');
  assert.equal(calculateDropZone(30, 70, 100, 100), 'center');
  assert.equal(calculateDropZone(50, 10, 100, 100), 'top');
  assert.equal(calculateDropZone(50, 90, 100, 100), 'bottom');
  assert.equal(calculateDropZone(10, 50, 100, 100), 'left');
  assert.equal(calculateDropZone(90, 50, 100, 100), 'right');
  // The edge band is a quarter of each dimension, so a wide pane keeps wide edges.
  assert.equal(calculateDropZone(240, 500, 1000, 1000), 'left');
  assert.equal(calculateDropZone(260, 500, 1000, 1000), 'center');
  // Exactly on the band's border is still an edge: the centre is strictly inside.
  assert.equal(calculateDropZone(25, 50, 100, 100), 'left');
});

console.log(failures === 0 ? '\npane tree: all checks passed' : `\npane tree: ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
