/**
 * The Caddy deployment trusts its proxy, and only its proxy.
 *
 * rite-server reads `X-Forwarded-For` only from a peer declared in `trusted_proxies`
 * (ADR 0026). In `deploy/compose.caddy.yml` that peer is Caddy, on the compose network, so
 * the file fixes the network's subnet, gives Caddy a fixed address on it, and declares that
 * address as a /32. The three are lines in one file that nothing ties together: an address
 * changed alone makes the declaration trust a peer that is not Caddy, and every visitor
 * shares one sign-up budget again — silently, since nothing fails. A declaration widened to
 * the subnet trusts a header any container later added to the network can write.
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

/** The service block `name:` inside `services:`, up to the next service. */
const serviceBlock = (name) => {
  const services = topBlock(CADDY, 'services') ?? '';
  const m = new RegExp(`^ {2}${name}:\\n((?: {4,}.*\\n|\\n)*)`, 'm').exec(services);
  return m ? m[1] : null;
};

/** Caddy's fixed address on the default network, or null. */
const caddyAddress = () => {
  const caddy = serviceBlock('caddy');
  assert.ok(caddy, 'deploy/compose.caddy.yml has no caddy service');
  const m = /^ {6}default:\s*\n {8}ipv4_address:\s*["']?([\d.]+)["']?\s*$/m.exec(caddy);
  return m ? m[1] : null;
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

check('Caddy has a fixed address inside that subnet', () => {
  const addr = caddyAddress();
  assert.ok(addr, 'the caddy service no longer sets an ipv4_address on the default network');
  const { a, b, c, prefix } = parseV4(subnets()[0]);
  const [w, x, y, z] = addr.split('.').map(Number);
  assert.ok(prefix === 24, 'this check reads a /24; widen it before the subnet');
  assert.ok(w === a && x === b && y === c, `${addr} is outside ${subnets()[0]}`);
  // .0 is the network, .255 the broadcast, .1 the gateway the runtime takes for itself.
  assert.ok(z > 1 && z < 255, `${addr} is an address the network itself uses`);
});

check('rite-server trusts Caddy alone, as a /32', () => {
  const trusted = trustedIn(CADDY);
  assert.ok(trusted, 'the rite service no longer declares RITE__trusted_proxies');
  assert.equal(
    trusted,
    `${caddyAddress()}/32`,
    "the trusted range is not Caddy's address alone",
  );
});

check('the subnet is private and no wider than a /24', () => {
  const { a, b, prefix } = parseV4(subnets()[0]);
  const private4 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  assert.ok(private4, `${subnets()[0]} is not a private range`);
  assert.ok(prefix >= 24, `${subnets()[0]} is wider than the two containers need`);
});

check('both services stay on that network', () => {
  // A service moved to another network would leave Caddy outside the trusted range.
  const rite = serviceBlock('rite');
  assert.ok(rite, 'deploy/compose.caddy.yml has no rite service');
  assert.doesNotMatch(rite, /^\s+networks:/m, 'rite joined a network of its own');
  const nets = /^ {4}networks:\s*\n((?: {6,}.*\n)*)/m.exec(serviceBlock('caddy'));
  assert.ok(nets, 'caddy names no network, so it has no fixed address');
  const names = [...nets[1].matchAll(/^ {6}([\w-]+):/gm)].map((m) => m[1]);
  assert.deepEqual(names, ['default'], 'caddy joined a network other than the default one');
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

check('docs/SERVER.md names the same subnet, address and declaration', () => {
  for (const value of [subnets()[0], caddyAddress(), trustedIn(CADDY)]) {
    assert.ok(DOC.includes(`\`${value}\``), `docs/SERVER.md does not name \`${value}\``);
  }
});

console.log(`\n${passed} checks passed`);
