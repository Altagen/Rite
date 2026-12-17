/**
 * What the hub's form sends for a remote server address.
 *
 * Loads apps/desktop/src/utils/remoteAddress.ts directly, so this tests the shipped
 * function. Run: node e2e/remote-address-check.mjs
 */
import assert from 'node:assert/strict';
import { withDefaultScheme } from '../apps/desktop/src/utils/remoteAddress.ts';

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

check('a bare host is sent as https', () => {
  assert.equal(withDefaultScheme('rite.example.com'), 'https://rite.example.com');
  assert.equal(
    withDefaultScheme('  rite.example.com:8443/base '),
    'https://rite.example.com:8443/base',
  );
  assert.equal(withDefaultScheme('localhost:1421'), 'https://localhost:1421');
});

check('a typed scheme is kept, whichever it is', () => {
  assert.equal(withDefaultScheme('http://127.0.0.1:8131'), 'http://127.0.0.1:8131');
  assert.equal(withDefaultScheme('HTTPS://Rite.Example.com'), 'HTTPS://Rite.Example.com');
  // The server refuses this one; rewriting it would hide what was typed.
  assert.equal(withDefaultScheme('ftp://rite.example.com'), 'ftp://rite.example.com');
});

check('nothing typed stays nothing', () => {
  assert.equal(withDefaultScheme('   '), '');
});

console.log(`\n${passed} checks passed`);
