/**
 * The snippets library as it is kept and as it travels (0.3.2).
 *
 * The half with no server in it: what is accepted back out of storage or out of a file,
 * what an import adds, and how the library is grouped. The two supports are the store's;
 * the order it writes in is pinned below, read from its source.
 *
 * Run: node e2e/snippets-check.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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

import {
  COMMAND_MAX,
  EXPORT_KIND,
  NAME_MAX,
  SNIPPETS_MAX,
  acceptedSnippets,
  categoriesOf,
  cleanCommand,
  exportSnippets,
  formatSnippets,
  groupedSnippets,
  importSnippets,
  mergeSnippets,
  readKept,
  snippetMatches,
} from '../apps/desktop/src/store/snippetsFormat.ts';

import { mockInvoke } from '../apps/desktop/src/utils/mockBackend.ts';

const src = readFileSync(new URL('../apps/desktop/src/store/snippets.ts', import.meta.url), 'utf8');

const s = (over = {}) => ({ id: 's-1', name: 'disk', command: 'df -h', ...over });

console.log('\nwhat is accepted back:');

check('the kept document reads back whole', () => {
  const list = [s(), s({ id: 's-2', name: 'logs', command: 'a\nb', category: 'ops' })];
  assert.deepEqual(acceptedSnippets(JSON.parse(formatSnippets(list))), list);
});

check('the pre-0.3.2 device array is read too, so it can be moved', () => {
  assert.deepEqual(acceptedSnippets([{ id: 's-df', name: 'Disk usage', command: 'df -h' }]), [
    { id: 's-df', name: 'Disk usage', command: 'df -h' },
  ]);
});

check('a row with no name or no command is not a snippet', () => {
  assert.deepEqual(
    acceptedSnippets({
      snippets: [{ name: '', command: 'x' }, { name: 'x', command: '  \n ' }, { name: 'x' }, 7],
    }),
    [],
  );
  assert.deepEqual(acceptedSnippets(null), []);
  assert.deepEqual(acceptedSnippets({ snippets: 'no' }), []);
});

check('a repeated id gets a new one rather than shadowing the first', () => {
  const got = acceptedSnippets([s(), s({ name: 'other' })]);
  assert.equal(got.length, 2);
  assert.equal(got[0].id, 's-1');
  assert.notEqual(got[1].id, 's-1');
});

check('names and categories are one line and capped; a command keeps its lines', () => {
  const [got] = acceptedSnippets([
    s({ name: `  a   b${'x'.repeat(NAME_MAX)}`, category: ' ops  team ', command: 'a  \r\nb\n\n' }),
  ]);
  assert.equal(got.name.length, NAME_MAX);
  assert.ok(got.name.startsWith('a b'));
  assert.equal(got.category, 'ops team');
  assert.equal(got.command, 'a\nb');
  assert.equal(cleanCommand('x'.repeat(COMMAND_MAX + 5)).length, COMMAND_MAX);
  assert.equal(acceptedSnippets([s({ category: '   ' })])[0].category, undefined);
});

check('a library is capped', () => {
  const many = Array.from({ length: SNIPPETS_MAX + 3 }, (_, i) => s({ id: `s-${i}` }));
  assert.equal(acceptedSnippets(many).length, SNIPPETS_MAX);
});

check('a kept text that does not read is null, not an empty library', () => {
  assert.equal(readKept('not json'), null);
  assert.equal(readKept('42'), null);
  assert.equal(readKept('null'), null);
  assert.equal(readKept('{"marks":[]}'), null);
  // A later build's document: left alone, even with a list this build could read.
  assert.equal(readKept(JSON.stringify({ version: 2, snippets: [s()] })), null);
  assert.equal(readKept(JSON.stringify({ version: '1', snippets: [] })), null);
  assert.deepEqual(readKept(formatSnippets([s()])), [s()]);
  assert.deepEqual(readKept('{"version":1,"snippets":[]}'), []);
  assert.deepEqual(readKept(JSON.stringify([s()])), [s()]);
});

console.log('\nexport and import:');

check('an export carries no ids and says what it is', () => {
  const file = JSON.parse(exportSnippets([s({ category: 'ops' }), s({ id: 's-2', name: 'b' })]));
  assert.equal(file.kind, EXPORT_KIND);
  assert.deepEqual(file.snippets, [
    { name: 'disk', command: 'df -h', category: 'ops' },
    { name: 'b', command: 'df -h' },
  ]);
});

check('importing an export adds what is new and skips what is held', () => {
  const held = [s()];
  const file = exportSnippets([s(), s({ name: 'logs', command: 'journalctl -f' })]);
  const once = importSnippets(held, file);
  assert.equal(once.added, 1);
  assert.equal(once.skipped, 1);
  assert.deepEqual(
    once.next.map((x) => x.name),
    ['disk', 'logs'],
  );
  assert.notEqual(once.next[1].id, 's-1');
  // The same file twice adds nothing the second time.
  const twice = importSnippets(once.next, file);
  assert.equal(twice.added, 0);
  assert.equal(twice.skipped, 2);
});

check('a same name with another command is added beside, not renamed', () => {
  const got = importSnippets([s()], exportSnippets([s({ command: 'df -i' })]));
  assert.equal(got.added, 1);
  assert.deepEqual(
    got.next.map((x) => [x.name, x.command]),
    [
      ['disk', 'df -h'],
      ['disk', 'df -i'],
    ],
  );
});

check('a file that is not a snippets file is refused, not read as empty', () => {
  assert.throws(() => importSnippets([], 'not json'), /not-json/);
  assert.throws(() => importSnippets([], '{"marks":[]}'), /not-snippets/);
  assert.throws(() => importSnippets([], '42'), /not-snippets/);
  assert.throws(() => importSnippets([], 'null'), /not-snippets/);
  assert.equal(importSnippets([], '{"snippets":[]}').added, 0);
});

check('a device library merges by the import rule into one that holds snippets', () => {
  const held = [s(), s({ id: 's-2', name: 'logs', command: 'journalctl -f' })];
  const device = [
    s({ id: 's-1' }),
    s({ id: 's-9', command: 'df -i' }),
    s({ id: 's-2', name: 'up', command: 'uptime' }),
  ];
  const got = mergeSnippets(held, device);
  assert.equal(got.added, 2);
  assert.equal(got.skipped, 1);
  assert.deepEqual(
    got.next.map((x) => [x.name, x.command]),
    [
      ['disk', 'df -h'],
      ['logs', 'journalctl -f'],
      ['disk', 'df -i'],
      ['up', 'uptime'],
    ],
  );
  // A device id never shadows one held.
  assert.equal(new Set(got.next.map((x) => x.id)).size, 4);
  const full = Array.from({ length: SNIPPETS_MAX }, (_, i) => s({ id: `f-${i}`, name: `n${i}` }));
  assert.equal(mergeSnippets(full, [s({ name: 'more' })]).added, 0);
});

console.log('\ngrouping and search:');

check('categories group folded, sorted, uncategorised last, names sorted', () => {
  const list = [
    s({ id: 'a', name: 'zz' }),
    s({ id: 'b', name: 'ps', category: 'Docker' }),
    s({ id: 'c', name: 'deploy', category: 'ci' }),
    s({ id: 'd', name: 'images', category: 'docker' }),
    s({ id: 'e', name: 'aa' }),
  ];
  assert.deepEqual(categoriesOf(list), ['ci', 'Docker']);
  assert.deepEqual(
    groupedSnippets(list).map((g) => [g.category, g.snippets.map((x) => x.name)]),
    [
      ['ci', ['deploy']],
      ['Docker', ['images', 'ps']],
      [null, ['aa', 'zz']],
    ],
  );
});

check('search reads the name, the category and every line of the command', () => {
  const x = s({ name: 'Deploy', category: 'ci', command: 'git pull\nmake release' });
  assert.ok(snippetMatches(x, 'deploy'));
  assert.ok(snippetMatches(x, 'CI'));
  assert.ok(snippetMatches(x, 'release'));
  assert.ok(snippetMatches(x, '  '));
  assert.ok(!snippetMatches(x, 'docker'));
});

console.log('\nthe store:');

check('EMPTY BY DEFAULT: no example commands are shipped', () => {
  assert.doesNotMatch(src, /defaults\s*=|translate\(/);
});

check('written first, then held; the device library is merged once, then dropped', () => {
  const save = src.slice(src.indexOf('const save ='), src.indexOf('const adopt ='));
  const wrote = Math.max(
    ...['await Backend.UserSnippets.set', 'await Backend.Snippets.put'].map((x) => save.indexOf(x)),
  );
  assert.ok(wrote > 0 && wrote < save.indexOf('set({ snippets: next'));
  const from = src.indexOf('const adopt =');
  const adopt = src.slice(from, src.indexOf('const leaveAlone', from));
  // Merged whatever the support holds: no early return on a non-empty one.
  assert.doesNotMatch(adopt, /held\.length/);
  assert.match(adopt, /mergeSnippets\(held, old\)/);
  const saved = adopt.indexOf('await save(next)');
  assert.ok(saved > 0 && saved < adopt.indexOf('deviceStore.removeItem(DEVICE_KEY)'));
  // A failed save keeps the device key: the catch returns before the removal.
  const failed = adopt.indexOf('return held;\n    }');
  assert.ok(failed > saved && failed < adopt.indexOf('deviceStore.removeItem(DEVICE_KEY)'));
  assert.match(src, /await Backend\.UserSnippets\.set\(await seal\(userKey, text\)\)/);
});

check('a kept text that does not read is never written or merged into', () => {
  assert.match(
    src,
    /if \(!held\) return leaveAlone\(\);[\s\S]*if \(!held\) return leaveAlone\(\);/,
  );
  const save = src.slice(src.indexOf('const save ='), src.indexOf('const adopt ='));
  // No support, no write — whoever holds a key.
  assert.match(save, /if \(get\(\)\.support === null\) \{\s*throw/);
});

check('a full library refuses one more', () => {
  const add = src.slice(src.indexOf('add: async'), src.indexOf('update: async'));
  assert.match(add, /length >= SNIPPETS_MAX\) throw new Error\(FULL\)/);
});

console.log('\nthe dev mock:');

// `check` is synchronous; the mock answers at once, so its promises are awaited here.
const mock = {
  vault: await mockInvoke('get_snippets'),
  account: await mockInvoke('user_snippets_get'),
  set: await mockInvoke('user_snippets_set', { blob: 'v1.sealed' }),
  after: await mockInvoke('user_snippets_get'),
  marks: await mockInvoke('user_marks_get'),
};
await mockInvoke('user_marks_set', { blob: 'v1.marks' });
mock.marksAfter = await mockInvoke('user_marks_get');

check('the account routes are mocked in their own shape: { blob, updatedAt }, blob in', () => {
  assert.deepEqual(mock.vault, { text: '', path: null });
  assert.deepEqual(mock.account, { blob: null, updatedAt: null });
  assert.equal(mock.set, null);
  assert.equal(mock.after.blob, 'v1.sealed');
  assert.equal(typeof mock.after.updatedAt, 'number');
  assert.deepEqual(mock.marks, { blob: null, updatedAt: null });
  assert.equal(mock.marksAfter.blob, 'v1.marks');
});

console.log();
if (failed) {
  console.log(`❌ ${failed} failed`);
  process.exit(1);
}
console.log('✅ the snippets library is kept, exported and imported as one shape');
