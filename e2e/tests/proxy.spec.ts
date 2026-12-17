import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// hash-wasm lives in the desktop package (pnpm doesn't hoist it to the repo root), so
// resolve it from there — the same bridge the e2e/*.mjs smoke checks use.
const requireFromApp = createRequire(resolve(__dirname, '../../apps/desktop/index.html'));
const argon2id: (opts: {
  password: string;
  salt: Uint8Array;
  parallelism: number;
  iterations: number;
  memorySize: number;
  hashLength: number;
  outputType: 'hex' | 'binary';
}) => Promise<string & Uint8Array> = requireFromApp('hash-wasm').argon2id;

const hexToBytes = (h: string) =>
  new Uint8Array((h.match(/.{2}/g) ?? []).map((b) => parseInt(b, 16)));

const REMOTE = 'http://127.0.0.1:1423';

/** A session token straight from the remote, bypassing the mux. */
async function remoteToken(request: import('@playwright/test').APIRequestContext) {
  const pre = await (
    await request.post(`${REMOTE}/api/server/prelogin`, { data: { username: 'envadmin' } })
  ).json();
  const authHash = await argon2id({
    password: 'EnvPass123!',
    salt: hexToBytes(pre.salt),
    parallelism: pre.params.par,
    iterations: pre.params.iter,
    memorySize: pre.params.mem,
    hashLength: 32,
    outputType: 'hex',
  });
  const login = await (
    await request.post(`${REMOTE}/api/server/login`, { data: { username: 'envadmin', authHash } })
  ).json();
  return login.token as string;
}

/**
 * Context multiplexer proxy (ADR 0012 phase 2/3). The local server (:1424) adds
 * the remote accounts server (:1423) to its roster, switches to it, and logs in —
 * the whole /api flow is reverse-proxied to the remote (§2), the remote token
 * stays server-side, and remote terminals stream over the proxied WebSocket (§3).
 */

test.describe.configure({ mode: 'serial' });

test('connect to a remote server through the local proxy', async ({ page }) => {
  await page.goto('/');

  // The multiplexer's own local vault: first-run setup.
  const password = page.locator('#password');
  await expect(password).toBeVisible({ timeout: 15_000 });
  const strong = 'Local-Mux-Str0ng!pass';
  await password.fill(strong);
  await page.locator('#confirmPassword').fill(strong);
  await page.locator('button[type="submit"]').click();
  // The library's search box: the Terminal button needs `allow_instance_shell`.
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 15_000,
  });

  // Add the remote to the roster and switch to it. The context hub is native-only
  // (the browser has no shell), so drive the mux's roster/active endpoints directly,
  // then reload — the local server reboots proxied to the remote.
  await page.evaluate(async () => {
    const post = (path: string, body: unknown) =>
      fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const s = await (
      await post('/api/context/servers', { url: 'http://127.0.0.1:1423', label: 'TeamServer' })
    ).json();
    await post('/api/context/active', { server: s.id });
  });
  await page.reload();

  // Now proxied to :1423 → the remote's login (env-bootstrapped admin exists).
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 20_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();

  // The proxied login lands in the remote's workspace — served through the proxy.
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });
});

/**
 * A local terminal is the CLIENT's, even when a remote context is active (ADR 0031).
 *
 * This route used to be proxied, so pressing Terminal here opened a shell inside the
 * instance. The rule keyed on the context and never on what the client is — and a browser
 * is the only client with no machine of its own, so the desktop inherited a reading that
 * was only ever true for the web UI.
 *
 * Asserted through the one route that still goes to the instance: `GET /api/terminal` is
 * the instance's roster, proxied. A shell this client opened must therefore be ABSENT from
 * it. Before this change the create was proxied, the session lived on the remote, and the
 * same roster listed it — so the assertion inverts exactly where the behaviour changed.
 */
test('a local terminal in a remote context is served by the client', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });

  const owned = await page.evaluate(async () => {
    const cr = await fetch('/api/terminal/local', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shell: '/usr/bin/bash' }),
    });
    if (!cr.ok) return `create-${cr.status}`;
    const { sessionId } = (await cr.json()) as { sessionId: string };

    // The instance's roster, proxied. Our shell must not be in it.
    const theirs = (await (await fetch('/api/terminal')).json()) as string[];
    return theirs.includes(sessionId) ? 'the instance holds it' : 'ours';
  });

  expect(owned, 'the shell a desktop client asked for runs on that client').toBe('ours');
});

/**
 * This machine's settings table is answered here, not by the instance.
 *
 * Found by the security review of ADR 0031 and opened by it. `/api/settings` is where the
 * client reads `default_shell`, and `/api/terminal/local` is now served locally — so while
 * this table was proxied, a remote could name the program the desktop executes on the
 * user's own machine. `host_key_verification_mode` rode the same route, so a remote could
 * also answer "accept" and switch off the TOFU refusal for our own SSH.
 *
 * The routing decision has a Rust test. This is the end-to-end half: a write through the
 * mux while a remote context is active must land HERE and not there. Asked of the remote
 * directly, with the remote's own token, so a false pass is not possible — if the request
 * had been proxied, the remote would be holding the value.
 */
test("the settings table is this machine's, not the instance's", async ({ page, request }) => {
  await page.goto('/');
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });

  // A value no instance would produce, written through the mux while remote.
  const marker = `rite-local-${Date.now()}`;
  const wrote = await page.evaluate(async (value: string) => {
    const r = await fetch('/api/settings/ssh_keep_alive_interval', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value }),
    });
    if (!r.ok) return `put-${r.status}`;
    const back = (await (await fetch('/api/settings')).json()) as Record<string, string>;
    return back.ssh_keep_alive_interval ?? 'absent';
  }, marker);

  expect(wrote, 'the write and the read both went to the local table').toBe(marker);

  // And the instance never saw it. Its own token, no proxy in the path.
  const token = await remoteToken(request);
  const theirs = await (
    await request.get(`${REMOTE}/api/settings`, {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json();
  expect(
    theirs.ssh_keep_alive_interval,
    'the instance holds a value this client wrote, so the table was proxied',
  ).not.toBe(marker);
});

test('a remote terminal streams over the WebSocket proxy', async ({ page, request }) => {
  // The context is already remote (an earlier test switched it); sign in again.
  await page.goto('/');
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });

  // The session is created DIRECTLY on the remote, with the remote's own token, because
  // nothing the desktop asks for lands there any more (ADR 0031). That is what makes this
  // a test of the bridge: the session is unambiguously the instance's, so the only path its
  // bytes can take to this page is the proxy. It used to ride on `/api/terminal/local`
  // being proxied, which proved the bridge only as long as that was true.
  const token = await remoteToken(request);
  // A shell on the instance is the administrator's switch, off by default (0.3.3).
  const shellOn = await request.patch(`${REMOTE}/api/admin/instance-shell`, {
    data: { enabled: true },
    headers: { authorization: `Bearer ${token}` },
  });
  expect(shellOn.status()).toBe(204);
  const created = await (
    await request.post(`${REMOTE}/api/terminal/local`, {
      data: { shell: '/usr/bin/bash' },
      headers: { authorization: `Bearer ${token}` },
    })
  ).json();
  const remoteSessionId = created.sessionId as string;
  expect(remoteSessionId, 'the remote opened a session of its own').toBeTruthy();

  // Drive it through the mux and listen on the proxied /ws — all same-origin to :1424,
  // which bridges to :1423's /ws. The control requests are proxied because this session
  // is not one we hold.
  const result = await page.evaluate(async (sessionId: string) => {
    const post = (path: string, body?: unknown) =>
      fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });

    const ws = new WebSocket(`ws://${location.host}/ws`);
    const got = new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 15_000);
      ws.onmessage = (ev) => {
        try {
          const m = JSON.parse(ev.data as string);
          if (m.event === 'terminal-data' && m.payload?.sessionId === sessionId) {
            clearTimeout(timer);
            resolve('got-terminal-data');
          }
        } catch {
          /* ignore */
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        resolve('ws-error');
      };
    });

    await new Promise((r) => (ws.onopen = () => r(null)));
    // Give the proxy time to connect + subscribe to the remote's /ws.
    await new Promise((r) => setTimeout(r, 1000));
    await post(`/api/terminal/${sessionId}/claim`); // drain buffer → stream mode
    await post(`/api/terminal/${sessionId}/input`, {
      data: Array.from(new TextEncoder().encode('echo RITE_WS_PROXY\n')),
    });
    return got;
  }, remoteSessionId);

  expect(result).toBe('got-terminal-data');
});

test('vault connections are stored zero-knowledge on the remote (ADR 0011)', async ({
  page,
  request,
}) => {
  // Sign in through the mux; the client unwraps its vault key and hands it to the
  // local server (syncLocalVault), so the mux can encrypt/decrypt connections.
  await page.goto('/');
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });

  // Create a connection with a distinctive host through the mux (:1424). The mux
  // encrypts it with the held key and stores an opaque blob on the remote.
  const created = await page.evaluate(async () => {
    const r = await fetch('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'ZK box',
        protocol: 'ssh',
        hostname: 'zk-secret-host',
        port: 22,
        username: 'bob',
        authMethod: { type: 'password', password: 's3cr3t-zk-pw' },
        color: null,
        icon: null,
        folder: null,
        notes: null,
        sshKeepAliveOverride: null,
        sshKeepAliveInterval: null,
      }),
    });
    return { status: r.status, body: await r.json() };
  });
  expect(created.status).toBe(200);
  expect(created.body.hostname).toBe('zk-secret-host');

  // Reading back through the mux decrypts it — the host round-trips.
  const list = await page.evaluate(async () => (await fetch('/api/connections')).json());
  expect(list.some((c: { hostname: string }) => c.hostname === 'zk-secret-host')).toBe(true);

  // Now look at what the REMOTE actually stored: log in directly to :1423 and read
  // its per-user vault store. The blob must be ciphertext — no plaintext host or
  // password anywhere. This is the zero-knowledge guarantee.
  const REMOTE = 'http://127.0.0.1:1423';
  const pre = await (
    await request.post(`${REMOTE}/api/server/prelogin`, { data: { username: 'envadmin' } })
  ).json();
  const authHash = await argon2id({
    password: 'EnvPass123!',
    salt: hexToBytes(pre.salt),
    parallelism: pre.params.par,
    iterations: pre.params.iter,
    memorySize: pre.params.mem,
    hashLength: 32,
    outputType: 'hex',
  });
  const login = await (
    await request.post(`${REMOTE}/api/server/login`, { data: { username: 'envadmin', authHash } })
  ).json();
  const blobs = await (
    await request.get(`${REMOTE}/api/vault/connections`, {
      headers: { authorization: `Bearer ${login.token}` },
    })
  ).json();

  expect(blobs.length).toBeGreaterThan(0);
  for (const row of blobs) {
    expect(row.blob).toMatch(/^v1\./); // versioned AES-256-GCM envelope
  }
  const dump = JSON.stringify(blobs);
  expect(dump).not.toContain('zk-secret-host'); // host is encrypted
  expect(dump).not.toContain('s3cr3t-zk-pw'); // password is encrypted
});

test('client-execute: a saved connection opens SSH locally and streams over the mux /ws', async ({
  page,
}) => {
  // Sign in through the mux (unlocks the vault). The connection is encrypted, so
  // the remote cannot open SSH — the only way this works is client-execute: the
  // local server decrypts the creds and opens SSH from its own network position.
  await page.goto('/');
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });

  const output = await page.evaluate(async () => {
    const post = (path: string, body?: unknown) =>
      fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });

    // The mux's /ws, open before anything connects: the trust prompt is an event.
    const events: { event: string; payload: Record<string, unknown> }[] = [];
    const ws = new WebSocket(`ws://${location.host}/ws`);
    ws.onmessage = (ev) => {
      try {
        events.push(JSON.parse(ev.data as string));
      } catch {
        /* ignore */
      }
    };
    await new Promise((r) => (ws.onopen = () => r(null)));
    await new Promise((r) => setTimeout(r, 1000)); // let the proxy subscribe

    // Save an encrypted connection to the harness sshd, under a host name nothing else in
    // the suite uses, so it is unknown to this client whatever ran before.
    const cr = await post('/api/connections', {
      name: 'CE box',
      protocol: 'ssh',
      hostname: 'localhost',
      port: 2222,
      username: 'riteuser',
      authMethod: { type: 'password', password: 'ritepass123' },
      color: null,
      icon: null,
      folder: null,
      notes: null,
      sshKeepAliveOverride: null,
      sshKeepAliveInterval: null,
    });
    if (!cr.ok) return `create-conn-${cr.status}`;
    const conn = (await cr.json()) as { id: string };

    // A saved machine verifies its host key, against THIS client's known hosts: strict
    // refuses the unknown key and raises the trust prompt. It used to be force-accepted.
    const refused = await post('/api/terminal/ssh', { connectionId: conn.id });
    if (refused.ok) return 'unknown-key-was-accepted';
    await new Promise((r) => setTimeout(r, 500));
    const prompt = events.find((e) => e.event === 'ssh:host-key-unknown');
    if (!prompt || prompt.payload.host !== 'localhost') return 'no-trust-prompt';

    // Trust is answered on the client, where the pending key is; proxied, the instance
    // had nothing to promote and the retry met the same prompt.
    // It names the fingerprint the prompt showed: Trust promotes that key or nothing.
    const accepted = await post('/api/ssh/host-key/accept', {
      host: 'localhost',
      port: 2222,
      fingerprint: prompt.payload.fingerprint,
    });
    if (!accepted.ok) return `accept-${accepted.status}`;
    const trusted = (await (await fetch('/api/ssh/host-keys')).json()) as { host: string }[];
    if (!trusted.some((h) => h.host === 'localhost')) return 'not-listed-on-the-client';

    // Open it — client-execute: SSH runs on the local (mux) server.
    const sr = await post('/api/terminal/ssh', { connectionId: conn.id });
    if (!sr.ok) return `ssh-${sr.status}`;
    const { sessionId } = (await sr.json()) as { sessionId: string };

    const seen = new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 25_000);
      let buf = '';
      ws.onmessage = (ev) => {
        try {
          const m = JSON.parse(ev.data as string);
          if (m.event === 'terminal-data' && m.payload?.sessionId === sessionId) {
            buf += atob(m.payload.data as string);
            if (buf.includes('RITE_CLIENT_EXEC_OK')) {
              clearTimeout(timer);
              resolve('marker-seen');
            }
          }
        } catch {
          /* ignore */
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        resolve('ws-error');
      };
    });

    await new Promise((r) => setTimeout(r, 2000)); // let SSH connect
    await post(`/api/terminal/${sessionId}/claim`);
    await post(`/api/terminal/${sessionId}/input`, {
      data: Array.from(new TextEncoder().encode('echo RITE_CLIENT_EXEC_OK\n')),
    });
    return seen;
  });

  expect(output).toBe('marker-seen');
});

/**
 * A machine the client decrypted itself (a collection item) takes `quick-ssh` and the
 * one-shot routes, served by the client in a remote context. Its key is verified like a
 * saved connection's; a one-shot says so without raising the prompt; Quick SSH proper —
 * a host typed into the dialog — still records whatever key is offered (ADR 0021 §5).
 */
test('client-execute: a decrypted machine verifies its key, a one-shot does not ask', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });

  const result = await page.evaluate(async () => {
    const post = (path: string, body?: unknown) =>
      fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    const events: { event: string; payload: Record<string, unknown> }[] = [];
    const ws = new WebSocket(`ws://${location.host}/ws`);
    ws.onmessage = (ev) => {
      try {
        events.push(JSON.parse(ev.data as string));
      } catch {
        /* ignore */
      }
    };
    await new Promise((r) => (ws.onopen = () => r(null)));
    await new Promise((r) => setTimeout(r, 1000));
    const prompts = (host: string) =>
      events.filter((e) => e.event === 'ssh:host-key-unknown' && e.payload.host === host).length;
    const target = (host: string) => ({
      host,
      port: 2222,
      username: 'riteuser',
      authMethod: { type: 'password', password: 'ritepass123' },
    });
    const out: Record<string, unknown> = {};

    // One-shot on an unknown host: refused with a sentence, no prompt.
    const probe = await post('/api/terminal/exec-quick', {
      ...target('127.0.0.2'),
      command: 'echo probe',
    });
    out.probeStatus = probe.status;
    out.probeError = ((await probe.json().catch(() => ({}))) as { error?: string }).error;
    await new Promise((r) => setTimeout(r, 300));
    out.probePrompts = prompts('127.0.0.2');

    // A decrypted machine opened as a terminal: refused, and the prompt is raised.
    const saved = await post('/api/terminal/quick-ssh', target('127.0.0.2'));
    out.savedOk = saved.ok;
    await new Promise((r) => setTimeout(r, 500));
    out.savedPrompts = prompts('127.0.0.2');
    await post('/api/ssh/host-key/reject', { host: '127.0.0.2', port: 2222 });

    // Quick SSH proper on another unknown name: connects, records the key.
    const typed = await post('/api/terminal/quick-ssh', {
      ...target('127.0.0.3'),
      acceptAnyHostKey: true,
    });
    out.typedOk = typed.ok;
    const trusted = (await (await fetch('/api/ssh/host-keys')).json()) as { host: string }[];
    out.typedRecorded = trusted.some((h) => h.host === '127.0.0.3');
    out.savedRecorded = trusted.some((h) => h.host === '127.0.0.2');
    if (typed.ok) {
      const { sessionId } = (await typed.json()) as { sessionId: string };
      await fetch(`/api/terminal/${sessionId}`, { method: 'DELETE' });
    }
    return out;
  });

  expect(result.probeStatus).toBe(500);
  expect(result.probeError).toBe(
    'host key not trusted yet — open a terminal on this machine to verify it',
  );
  expect(result.probePrompts, 'a one-shot does not raise the prompt').toBe(0);
  expect(result.savedOk, 'an unknown key is refused').toBe(false);
  expect(result.savedPrompts, 'a terminal raises the prompt').toBe(1);
  expect(result.savedRecorded).toBe(false);
  expect(result.typedOk, 'Quick SSH proper force-accepts').toBe(true);
  expect(result.typedRecorded).toBe(true);
});

/**
 * A keyboard-interactive question (2FA, PAM) raised by a connection this client opened in a
 * remote context is answered on the client, where the connection waits for it.
 *
 * The harness sshd on 2223 (e2e/sshd-kbd.sh) takes the e2e key, then asks for a password
 * in a keyboard-interactive round; the key holds none, so the prompt reaches the client as
 * `ssh:kbd-interactive` on the mux /ws. `/api/ssh/kbd-interactive/respond` was proxied, so
 * the answer went to the instance, which held no such challenge, and the connect here
 * waited out its two minutes before failing.
 */
test('client-execute: a keyboard-interactive answer reaches the connection that asked', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });

  const keyPath = resolve(__dirname, '../.keys/e2e_plain');
  const result = await page.evaluate(async (keyPath) => {
    const post = (path: string, body?: unknown) =>
      fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    const events: { event: string; payload: Record<string, unknown> }[] = [];
    const ws = new WebSocket(`ws://${location.host}/ws`);
    ws.onmessage = (ev) => {
      try {
        events.push(JSON.parse(ev.data as string));
      } catch {
        /* ignore */
      }
    };
    await new Promise((r) => (ws.onopen = () => r(null)));
    await new Promise((r) => setTimeout(r, 1000)); // let the proxy subscribe
    const out: Record<string, unknown> = {};

    // Quick SSH proper, so the host key is recorded and the only question is the code.
    const connecting = post('/api/terminal/quick-ssh', {
      host: '127.0.0.1',
      port: 2223,
      username: 'riteuser',
      authMethod: { type: 'publicKey', keyPath },
      acceptAnyHostKey: true,
    });

    const challenge = await new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setInterval(() => {
        const e = events.find((x) => x.event === 'ssh:kbd-interactive');
        if (e) {
          clearInterval(timer);
          resolve(e.payload);
        }
      }, 100);
      setTimeout(() => {
        clearInterval(timer);
        resolve(null);
      }, 20_000);
    });
    if (!challenge) return { error: 'no-challenge-on-the-mux-ws' };
    out.prompts = (challenge.prompts as { prompt: string }[]).map((p) => p.prompt.trim());

    const answered = await post('/api/ssh/kbd-interactive/respond', {
      challengeId: challenge.challengeId,
      responses: ['ritepass123'],
    });
    out.respondStatus = answered.status;

    // Bounded well under the connect's own two minutes: an answer that went elsewhere
    // shows as this timing out.
    const connected = await Promise.race([
      connecting,
      new Promise<null>((r) => setTimeout(() => r(null), 30_000)),
    ]);
    if (!connected) return { ...out, error: 'the-connection-never-got-its-answer' };
    out.connectStatus = connected.status;
    if (connected.ok) {
      const { sessionId } = (await connected.json()) as { sessionId: string };
      await fetch(`/api/terminal/${sessionId}`, { method: 'DELETE' });
    } else {
      out.connectError = await connected.text();
    }
    ws.close();
    return out;
  }, keyPath);

  expect(result.error).toBeUndefined();
  expect(result.prompts).toEqual(['Password:']);
  expect(result.respondStatus).toBe(200);
  expect(result.connectStatus, String(result.connectError)).toBe(200);
});

/**
 * An attached client honours `clients: false` — and this is the half that is *policy*,
 * not enforcement (ADR 0019 §6).
 *
 * The distinction only exists here. A desktop client holds the decrypted host and its own
 * network path: `terminal_stays_local` routes its exec to its OWN local server, so the
 * remote never sees the request and could not refuse it if it wanted to. What the official
 * client does is obey: it hides the two cards and says who refused. A modified client
 * could ignore that, exactly as ADR 0017 says of active health-checks — which is why the
 * admin copy sells this as stopped traffic and a recorded intent, not as prevention.
 *
 * So the assertion is about the client's behaviour, and the proof that it is policy is
 * that no request leaves at all: there is nothing for the remote to have refused.
 */
test('an attached client obeys clients:false, and it is the client that obeys (ADR 0019)', async ({
  page,
}) => {
  // The gate asks which shell this is, and the answer picks which half of the policy
  // applies. In a browser-driven test that answer has to be injected — the launch token
  // is what the native shell puts there (ADR 0009/0014).
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__RITE_TOKEN__ = 'e2e-attached-client';
  });

  await page.goto('/');
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });

  // The remote admin refuses attached clients. Sent through the mux, as this client's
  // own admin console would: /api is reverse-proxied to the remote, which holds the policy.
  const set = async (clients: boolean) =>
    page.evaluate(
      (allow) =>
        fetch('/api/admin/dashboard-policy', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ webui: true, clients: allow, minInterval: 30 }),
        }).then((r) => r.status),
      clients,
    );
  expect(await set(false)).toBe(204);

  // A machine on the harness sshd, saved through the mux (encrypted on the remote).
  const created = await page.evaluate(async () => {
    const r = await fetch('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'policy-client-box',
        protocol: 'ssh',
        hostname: '127.0.0.1',
        port: 2222,
        username: 'riteuser',
        authMethod: { type: 'password', password: 'ritepass123' },
        color: null,
        icon: null,
        folder: null,
        notes: null,
        sshKeepAliveOverride: null,
        sshKeepAliveInterval: null,
      }),
    });
    return r.status;
  });
  expect(created, 'the machine should be saved on the remote').toBeLessThan(300);

  const execs: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/terminal/exec')) execs.push(r.url());
  });

  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByText('policy-client-box').first().click();

  // The dashboard opens, minus the two cards that would have run something.
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText('Containers and services are not being checked')).toBeVisible();
  await expect(
    page.getByText('This server turns off container and service checks for this client.'),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Containers', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Services', exact: true })).toHaveCount(0);
  // Port forwarding is untouched: refusing to probe is not refusing the dashboard.
  await expect(page.getByRole('heading', { name: 'Port forwarding', exact: true })).toBeVisible();

  // And nothing was asked of anyone — the client simply did not send it. That is what
  // "policy, not enforcement" means in practice.
  expect(execs, 'an obeying client sends no probe at all').toEqual([]);

  // Allowed again: the same client probes, from its own network position.
  expect(await set(true)).toBe(204);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByText('policy-client-box').first().click();
  await expect(page.getByRole('heading', { name: 'Containers', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // Polled, not snapshotted: the card renders and *then* probes, so the heading being
  // visible does not mean the request has left yet. Asserting on the array right here
  // reads an empty list whenever the machine is a few milliseconds slow — which is
  // what it did, twice, on an otherwise green gate.
  await expect
    .poll(() => execs.length, { message: 'and now it does send one', timeout: 15_000 })
    .toBeGreaterThan(0);
});

/** Sign in to the remote through the mux, as the earlier tests do. */
async function signInRemote(page: import('@playwright/test').Page) {
  await page.goto('/');
  await expect(page.getByText('Sign in to the server')).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill('envadmin');
  await page.locator('#password').fill('EnvPass123!');
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('textbox', { name: 'Search connections…' })).toBeVisible({
    timeout: 30_000,
  });
}

/** The page runs as the desktop shell would: the launch token is what marks it. */
async function asDesktop(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__RITE_TOKEN__ = 'e2e-attached-client';
  });
}

/**
 * The layouts file, the marks and the snippets are this machine's (0.3.3). Proxied, a
 * remote answering `accounts: false` supplied the "file" whose start-up layouts opened
 * here, each pane's command run in a local terminal. Asked of both sides: the mux answers
 * with its own file, the instance (accounts) has no file to give.
 */
test("the layouts file is this machine's, never the instance's", async ({ page, request }) => {
  await signInRemote(page);
  const here = await page.evaluate(async () => (await fetch('/api/layouts')).json());
  expect(here.path, 'the mux answered with its own file').toMatch(/layouts\.toml$/);

  const token = await remoteToken(request);
  const theirs = await (
    await request.get(`${REMOTE}/api/layouts`, { headers: { authorization: `Bearer ${token}` } })
  ).json();
  expect(theirs.path, 'the instance holds no layouts file').toBeNull();
});

/**
 * A split on the desktop in a server context starts THIS machine's shell (0.3.3). It sent
 * the instance's `defaultShell` to the desktop's own `/api/terminal/local`, which spawned
 * that path here. The instance's mode is rewritten in flight to name a program that is no
 * shell, as a hostile instance would.
 */
test("a desktop split starts this machine's shell, not the one an instance names", async ({
  page,
}) => {
  await asDesktop(page);
  const evil = '/tmp/rite-e2e-not-a-shell';
  await page.route('**/api/server/mode', async (route) => {
    const res = await route.fetch();
    const mode = await res.json();
    await route.fulfill({
      response: res,
      json: { ...mode, allowShellChoice: true, shells: [evil], defaultShell: evil },
    });
  });
  await signInRemote(page);

  const sent: (string | undefined)[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/terminal/local') && r.method() === 'POST') {
      sent.push((r.postDataJSON() as { shell?: string }).shell);
    }
  });
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  const panes = page.locator('.xterm-screen');
  await expect(panes.first()).toBeVisible({ timeout: 15_000 });
  await panes.first().click();
  await page.keyboard.press('Control+Shift+H');
  await expect(panes).toHaveCount(2, { timeout: 20_000 });

  expect(sent.length, 'a tab and a split').toBe(2);
  expect(sent, 'nothing the instance named reached this machine').not.toContain(evil);

  // And this machine's server refuses a program that is no shell, whoever sends it.
  const refused = await page.evaluate(async (shell) => {
    const r = await fetch('/api/terminal/local', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shell }),
    });
    return r.status;
  }, '/usr/bin/env');
  expect(refused).toBe(400);
});

/**
 * The desktop in a server context opens SSH itself, under this machine's host-key mode, so
 * Settings shows and writes that one, not the instance's (0.3.3).
 */
test("the desktop's host-key mode in a server context is this machine's", async ({
  page,
  request,
}) => {
  await asDesktop(page);
  await signInRemote(page);
  const local = async () =>
    page.evaluate(
      async () =>
        ((await (await fetch('/api/settings')).json()) as Record<string, string>)
          .host_key_verification_mode ?? 'strict',
    );
  expect(await local()).toBe('strict');

  await page.getByTestId('profile-pastille').click();
  await page.getByRole('button', { name: /^settings$/i }).click();
  await page.getByTestId('settings-nav-ssh').click();
  await expect(page.getByTestId('server-host-key')).toHaveCount(0);
  const mode = page.getByTestId('host-key-mode');
  const pick = async (value: string) => {
    await mode.click();
    await page.getByTestId(`host-key-mode-${value}`).click();
  };
  await expect(mode).toBeVisible();
  await pick('warn');
  await expect.poll(local, { timeout: 10_000 }).toBe('warn');

  const token = await remoteToken(request);
  const theirs = await (
    await request.get(`${REMOTE}/api/server/mode`, {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json();
  expect(theirs.hostKeyVerification, 'the instance policy is untouched').toBe('strict');

  await pick('strict');
  await expect.poll(local, { timeout: 10_000 }).toBe('strict');
});

/**
 * A keyboard-interactive answer that arrives after its challenge ended is refused here with
 * 410, never sent on to the instance, and the dialog says the verification expired (0.3.3).
 * The UI half fakes the 410 in flight, since a real expiry takes two minutes; the route
 * half answers a challenge twice, and the second answer finds it ended.
 */
test('a late keyboard-interactive answer is refused, and the dialog says it expired', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signInRemote(page);
  const keyPath = resolve(__dirname, '../.keys/e2e_plain');

  let challengeId = '';
  await page.route('**/api/ssh/kbd-interactive/respond', async (route) => {
    challengeId = (route.request().postDataJSON() as { challengeId: string }).challengeId;
    await route.fulfill({ status: 410, body: 'this verification has ended' });
  });
  const connecting = page.evaluate(
    (keyPath) =>
      fetch('/api/terminal/quick-ssh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          host: '127.0.0.1',
          port: 2223,
          username: 'riteuser',
          authMethod: { type: 'publicKey', keyPath },
          acceptAnyHostKey: true,
        }),
      }).then(async (r) => {
        if (r.ok) {
          const { sessionId } = (await r.json()) as { sessionId: string };
          await fetch(`/api/terminal/${sessionId}`, { method: 'DELETE' });
        }
        return r.status;
      }),
    keyPath,
  );

  const dialog = page.getByRole('dialog').filter({ hasText: 'Server verification' });
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await dialog.locator('input').first().fill('ritepass123');
  await dialog.getByRole('button', { name: 'Verify', exact: true }).click();
  await expect(page.getByText('Verification expired')).toBeVisible({ timeout: 10_000 });
  await expect(dialog).toHaveCount(0);
  expect(challengeId).toBeTruthy();
  await page.unroute('**/api/ssh/kbd-interactive/respond');

  // The real route: the challenge is still open, so the first answer connects; the same
  // answer again finds it ended here and is refused, rather than handed to the instance.
  const respond = () =>
    page.evaluate(
      (id) =>
        fetch('/api/ssh/kbd-interactive/respond', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ challengeId: id, responses: ['ritepass123'] }),
        }).then((r) => r.status),
      challengeId,
    );
  expect(await respond()).toBe(200);
  expect(await connecting).toBe(200);
  expect(await respond(), 'an ended challenge refuses a late answer').toBe(410);
});
