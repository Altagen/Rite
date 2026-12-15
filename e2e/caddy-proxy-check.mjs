/**
 * The Caddy deployment trusts its proxy, and only its proxy.
 *
 * rite-server reads `X-Forwarded-For` only from a peer declared in `trusted_proxies`
 * (ADR 0026). In `deploy/compose.caddy.yml` that peer is Caddy, on the compose network, so
 * the file fixes the network's subnet and declares exactly that subnet. The two are two
 * lines in one file that nothing ties together: a subnet changed alone makes the
 * declaration trust a range Caddy is not in, and every visitor shares one sign-up budget
 * again — silently, since nothing fails. A declaration widened alone trusts a header any
 * container on a wider range can write.
 *
 * And the files without a proxy keep trusting nothing: a declaration copied into
 * `compose.yml`, where the client reaches rite-server directly, would let the client name
 * any address it likes.
 *
 * Text and not a YAML parser: the repository has none at its root, and the shapes read here
 * are the few lines this file controls.
 *
 * Run: node e2e/caddy-proxy-check.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
/** The file without its comments, so a commented example never counts as a declaration. */
const code = (text) =>
  text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

const CADDY = code(read('deploy/compose.caddy.yml'));
const CADDYFILE = code(read('deploy/Caddyfile'));
const DOC = read('docs/SERVER.md');

/** The top-level block `name:` up to the next top-level key. */
const topBlock = (text, name) => {
  const m = new RegExp(`^${name}:\\n((?:[ \\t]+.*\\n|\\n)*)`, 'm').exec(`${text}\n`);
  return m ? m[1] : null;
};

/** The subnets the default network declares. */
const subnets = () => {
  const networks = topBlock(CADDY, 'networks');
  assert.ok(networks, 'deploy/compose.caddy.yml no longer declares its network');
  assert.match(networks, /^ {2}default:\s*$/m, 'the declared network is not the default one');
  return [...networks.matchAll(/subnet:\s*["']?([^\s"']+)["']?/g)].map((m) => m[1]);
};

/** What the rite service declares as trusted, or null. */
const trustedIn = (text) => {
  const m = /RITE__trusted_proxies:\s*["']?([^"'\n]*)["']?/.exec(text);
  return m ? m[1].trim() : null;
};

const parseV4 = (cidr) => {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr);
  assert.ok(m, `\`${cidr}\` is not an IPv4 range`);
  const [a, b, c, d, prefix] = m.slice(1).map(Number);
  return { a, b, c, d, prefix };
};

check('the compose network has exactly one fixed subnet', () => {
  const s = subnets();
  assert.equal(s.length, 1, `the default network declares ${s.length} subnets`);
});

check('rite-server trusts exactly that subnet', () => {
  const [subnet] = subnets();
  const trusted = trustedIn(CADDY);
  assert.ok(trusted, 'the rite service no longer declares RITE__trusted_proxies');
  assert.equal(trusted, subnet, 'the trusted range and the network the proxy is on differ');
});

check('the subnet is private and no wider than a /24', () => {
  const { a, b, prefix } = parseV4(subnets()[0]);
  const private4 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  assert.ok(private4, `${subnets()[0]} is not a private range`);
  assert.ok(prefix >= 24, `${subnets()[0]} is wider than the two containers need`);
});

check('both services stay on that network', () => {
  // A service moved to another network would leave Caddy outside the trusted range.
  const services = topBlock(CADDY, 'services');
  assert.ok(services, 'deploy/compose.caddy.yml has no services');
  assert.doesNotMatch(services, /^\s+networks:/m, 'a service joined a network of its own');
  assert.match(services, /^ {2}caddy:/m);
  assert.match(services, /^ {2}rite:/m);
});

check('Caddy forwards the address it saw, untouched', () => {
  // `reverse_proxy` sets X-Forwarded-For by default; a header_up on it would hand
  // rite-server whatever the directive writes instead.
  assert.match(CADDYFILE, /reverse_proxy\s+rite:1421/);
  assert.doesNotMatch(CADDYFILE, /X-Forwarded-For/i, 'the Caddyfile rewrites X-Forwarded-For');
});

check('the files without a proxy trust nothing', () => {
  for (const f of [
    'deploy/compose.yml',
    'deploy/compose.tls.yml',
    'deploy/compose.bootstrap.yml',
  ]) {
    assert.equal(trustedIn(code(read(f))), null, `${f} declares a trusted proxy`);
  }
  assert.doesNotMatch(code(read('deploy/rite.toml')), /trusted_proxies/);
});

check('docs/SERVER.md names the same subnet', () => {
  assert.ok(DOC.includes(subnets()[0]), `docs/SERVER.md does not name ${subnets()[0]}`);
});

console.log(`\n${passed} checks passed`);
