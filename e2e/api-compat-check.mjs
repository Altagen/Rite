/**
 * The API compatibility table, the server's constants and the client's comparison agree.
 *
 * - `docs/API-COMPATIBILITY.md` has a row for the current release, and that row says what
 *   `API_VERSION` and `MIN_CLIENT` say. A release that forgets the table, or raises the
 *   minimum without writing it down, fails here.
 * - The client's `CLIENT_API_VERSION` is the server's `API_VERSION`: one release, one API.
 * - `apiCompat` names the right side for each case of ADR 0008, on exact values.
 *
 * Run: node e2e/api-compat-check.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CLIENT_API_VERSION,
  apiCompat,
  compareVersions,
} from '../apps/desktop/src/utils/apiCompat.ts';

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

const lib = read('packages/rite-server/src/lib.rs');
const apiVersion = Number(lib.match(/^const API_VERSION: u32 = (\d+);/m)?.[1]);
const minClient = lib.match(/^const MIN_CLIENT: &str = "([^"]+)";/m)?.[1];
const minClientSince = lib.match(/^const MIN_CLIENT_SINCE: &str = "([^"]+)";/m)?.[1];
const release = read('Cargo.toml').match(
  /^\[workspace\.package\][^[]*?^version = "([^"]+)"/ms,
)?.[1];

check('the server constants and the release are read', () => {
  assert.ok(Number.isInteger(apiVersion), 'API_VERSION not found');
  assert.ok(minClient, 'MIN_CLIENT not found');
  assert.ok(release, 'workspace version not found');
});

check('the table has a row for the current release, matching the server', () => {
  const rows = read('docs/API-COMPATIBILITY.md')
    .split('\n')
    .map((l) => l.match(/^\| (\d+\.\d+\.\d+) \| (\d+) \| (\d+\.\d+\.\d+) \|$/))
    .filter(Boolean);
  const row = rows.find((r) => r[1] === release);
  assert.ok(row, `no row for ${release} in docs/API-COMPATIBILITY.md`);
  assert.equal(Number(row[2]), apiVersion, `API for ${release}`);
  assert.equal(row[3], minClient, `oldest client for ${release}`);
});

check('MIN_CLIENT_SINCE is the release that set the oldest client, per the table', () => {
  // Newest first; walk back from the current release while the minimum stays the same.
  const rows = read('docs/API-COMPATIBILITY.md')
    .split('\n')
    .map((l) => l.match(/^\| (\d+\.\d+\.\d+) \| (\d+) \| (\d+\.\d+\.\d+) \|$/))
    .filter(Boolean);
  let i = rows.findIndex((r) => r[1] === release);
  assert.ok(i >= 0, `no row for ${release}`);
  while (i + 1 < rows.length && rows[i + 1][3] === minClient) i++;
  assert.equal(minClientSince, rows[i][1]);
});

check("the client's API is the server's", () => {
  assert.equal(CLIENT_API_VERSION, apiVersion);
});

check('versions compare by number, not by text', () => {
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('0.1.2', '0.1.2'), 0);
  assert.equal(compareVersions('0.1.1', '0.1.2'), -1);
  assert.equal(compareVersions('0.3.1-rc.1', '0.3.1'), 0);
});

check('each case names the right side', () => {
  const server = { apiVersion: 2, minClient: '0.4.0' };
  assert.deepEqual(apiCompat(server, '0.3.9', 2), {
    kind: 'clientOld',
    minClient: '0.4.0',
    serverApi: 2,
  });
  assert.deepEqual(apiCompat(server, '0.5.0', 1), {
    kind: 'clientOld',
    minClient: '0.4.0',
    serverApi: 2,
  });
  assert.deepEqual(apiCompat({ apiVersion: 1, minClient: '0.1.2' }, '0.5.0', 2), {
    kind: 'serverApiOld',
    serverApi: 1,
    clientApi: 2,
  });
  assert.deepEqual(apiCompat({ apiVersion: 1, minClient: '0.1.2' }, '0.3.0', 1), { kind: 'ok' });
  assert.deepEqual(apiCompat({ apiVersion: 2, minClient: '0.4.0' }, '0.4.0', 2), { kind: 'ok' });
});

console.log(`\napi-compat-check: ${passed} passed`);
