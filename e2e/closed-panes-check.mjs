/**
 * What the reopen stack keeps of a closed pane or tab (`store/closedPanes.ts`).
 *
 * Loads the shipped module raw in Node. The browser half — that Ctrl+Shift+T opens the
 * kept panes again — is `e2e/tests/pane-reopen.spec.ts`.
 */
import assert from 'node:assert/strict';
import { isQuickSsh, keptLeaf, keptTree } from '../apps/desktop/src/store/closedPanes.ts';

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

const term = (id, connectionId, initialCommand) => ({
  id,
  type: 'terminal',
  session: {
    id: `s-${id}`,
    connectionId,
    connectionName: connectionId.startsWith('quick-') ? 'root@10.0.0.9' : `m-${id}`,
    ...(initialCommand === undefined ? {} : { initialCommand }),
  },
});
const split = (id, a, b) => ({ id, type: 'split', direction: 'horizontal', children: [a, b] });
const leaves = (n) =>
  n.type === 'split' ? [...leaves(n.children[0]), ...leaves(n.children[1])] : [n];

check('a kept pane has no command left to run', () => {
  const kept = keptLeaf(term('a', 'm1', 'deploy --token=s3cret'));
  assert.equal('initialCommand' in kept.session, false);
  assert.equal(kept.session.connectionId, 'm1');
});

check('a pane with no command is kept as it is', () => {
  const leaf = term('a', 'local');
  assert.equal(keptLeaf(leaf), leaf);
});

check('a Quick SSH pane is one by its id, not its label', () => {
  assert.equal(isQuickSsh(term('a', 'quick-123')), true);
  assert.equal(isQuickSsh(term('a', 'm1')), false);
  assert.equal(isQuickSsh({ id: 'f', type: 'files', side: { kind: 'local' } }), false);
});

check('a tab keeps its saved panes, without commands, and drops its Quick SSH ones', () => {
  const tree = split(
    's1',
    term('a', 'm1', 'tail -f log'),
    split('s2', term('q', 'quick-1'), term('b', 'local', 'ls')),
  );
  const kept = keptTree(tree);
  const ids = leaves(kept).map((l) => l.id);
  assert.deepEqual(ids, ['a', 'b']);
  for (const l of leaves(kept)) assert.equal('initialCommand' in l.session, false, l.id);
});

check('a tab of Quick SSH panes only keeps nothing', () => {
  assert.equal(keptTree(split('s', term('q1', 'quick-1'), term('q2', 'quick-2'))), null);
});

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nclosed panes: all checks passed');
