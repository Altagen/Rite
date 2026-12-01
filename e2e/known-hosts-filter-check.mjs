/**
 * The trusted-hosts filter in Settings → SSH: what a query keeps, and in what order.
 *
 * Loads apps/desktop/src/utils/knownHostsFilter.ts directly, so this tests the shipped
 * function. Run: node e2e/known-hosts-filter-check.mjs
 */
import assert from 'node:assert/strict';
import { filterKnownHosts } from '../apps/desktop/src/utils/knownHostsFilter.ts';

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

const host = (host, port, fingerprint, keyType = 'ssh-ed25519') => ({
  id: `${host}:${port}`,
  host,
  port,
  keyType,
  fingerprint,
  addedAt: 1,
  lastSeenAt: 1,
});
const hosts = [
  host('web.example', 22, 'SHA256:aaaa'),
  host('db.example', 2222, 'SHA256:bbbb', 'ecdsa-sha2-nistp256'),
  host('db.example', 22, 'SHA256:cccc'),
  host('10.0.0.5', 22, 'SHA256:dddd'),
];
const ids = (list) => list.map((h) => h.id);

check('no query keeps every host, sorted by name then port', () => {
  assert.deepEqual(ids(filterKnownHosts(hosts, '  ')), [
    '10.0.0.5:22',
    'db.example:22',
    'db.example:2222',
    'web.example:22',
  ]);
});

check('a query matches the name, case-insensitively', () => {
  assert.deepEqual(ids(filterKnownHosts(hosts, 'DB.')), ['db.example:22', 'db.example:2222']);
});

check('a query matches host:port, the key type and the fingerprint', () => {
  assert.deepEqual(ids(filterKnownHosts(hosts, 'example:2222')), ['db.example:2222']);
  assert.deepEqual(ids(filterKnownHosts(hosts, 'ecdsa')), ['db.example:2222']);
  assert.deepEqual(ids(filterKnownHosts(hosts, 'sha256:dddd')), ['10.0.0.5:22']);
});

check('a query that matches nothing keeps nothing', () => {
  assert.deepEqual(filterKnownHosts(hosts, 'nowhere'), []);
});

check('the list it was given is left in its order', () => {
  const before = ids(hosts);
  filterKnownHosts(hosts, '');
  assert.deepEqual(ids(hosts), before);
});

console.log(`\n${passed} checks passed`);
