import { test, expect, type APIRequestContext } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { openSync, ftruncateSync, closeSync, rmSync } from 'node:fs';
import { ensureCollection, createMachine } from './support/localVault';

/**
 * The SFTP routes against OpenSSH's own `sftp-server` (ADR 0034).
 *
 * The SSH harness runs the server users meet, so this is the protocol as it is spoken
 * in the field rather than a stand-in written for the test. Measured at the API: the
 * pane is built on these routes, and every behaviour the pane relies on is here — a
 * listing, a streamed upload that never leaves a partial file under the final name, a
 * refusal to overwrite unless asked, a download that returns the same bytes.
 */

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function hostKeyMode(api: APIRequestContext): Promise<string | null> {
  const res = await api.get('/api/settings/host_key_verification_mode');
  return res.ok() ? ((await res.json()).value ?? null) : null;
}

test('a remote directory can be listed, written, read back, renamed and removed', async ({
  request,
}) => {
  const before = await hostKeyMode(request);
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  try {
    const collection = await ensureCollection(request, 'e2e-sftp');
    const machine = await createMachine(request, collection, { name: `sftp-${Date.now()}` });

    const opened = await request.post('/api/sftp/open', { data: { connectionId: machine } });
    expect(opened.ok(), `open: ${opened.status()} ${await opened.text()}`).toBeTruthy();
    const { sftpId, home } = (await opened.json()) as { sftpId: string; home: string };
    expect(home).toMatch(/^\//);
    const api = (op: string) => `/api/sftp/${sftpId}/${op}`;

    // The start directory lists, directories first.
    const listed = await request.get(api('list'));
    expect(listed.ok()).toBeTruthy();
    expect(((await listed.json()) as { path: string }).path).toBe(home);

    // A fresh directory to work in.
    const name = `rite-e2e-${Date.now()}`;
    const made = await request.post(api('mkdir'), { data: { dir: home, name } });
    expect(made.ok(), await made.text()).toBeTruthy();
    const dir = ((await made.json()) as { path: string }).path;
    expect(dir).toBe(`${home}/${name}`);
    expect((await request.post(api('mkdir'), { data: { dir: home, name } })).status()).toBe(409);

    // A small upload, then the same name again: refused unless overwrite is asked for.
    const put = (file: string, body: Buffer, overwrite = false) =>
      request.put(
        `${api('upload')}?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(file)}${overwrite ? '&overwrite=true' : ''}`,
        { data: body, headers: { 'content-type': 'application/octet-stream' } },
      );
    const hello = Buffer.from('hello from rite\n');
    const up = await put('hello.txt', hello);
    expect(up.ok(), await up.text()).toBeTruthy();
    expect(((await up.json()) as { path: string }).path).toBe(`${dir}/hello.txt`);
    expect((await put('hello.txt', Buffer.from('other'))).status()).toBe(409);
    const replaced = Buffer.from('replaced\n');
    expect((await put('hello.txt', replaced, true)).ok()).toBeTruthy();

    // 3 MB: past axum's 2 MB limit on whole-body extractors, so it has to stream.
    const big = randomBytes(3 * 1024 * 1024);
    expect((await put('big.bin', big)).ok()).toBeTruthy();

    // What the directory now holds: both files, their sizes, and no `.rite-part` left.
    const inside = (await (
      await request.get(`${api('list')}?path=${encodeURIComponent(dir)}`)
    ).json()) as {
      entries: { name: string; kind: string; size: number }[];
    };
    expect(inside.entries.map((e) => e.name).sort()).toEqual(['big.bin', 'hello.txt']);
    expect(inside.entries.find((e) => e.name === 'big.bin')?.size).toBe(big.length);
    expect(inside.entries.find((e) => e.name === 'hello.txt')?.size).toBe(replaced.length);

    // Read back: the same bytes, offered as a download under its own name.
    const down = await request.get(
      `${api('download')}?path=${encodeURIComponent(`${dir}/big.bin`)}`,
    );
    expect(down.ok()).toBeTruthy();
    expect(down.headers()['content-disposition']).toContain('filename="big.bin"');
    expect(sha(await down.body())).toBe(sha(big));
    const small = await request.get(
      `${api('download')}?path=${encodeURIComponent(`${dir}/hello.txt`)}`,
    );
    expect((await small.body()).toString()).toBe(replaced.toString());

    // Rename in place; onto a taken name is refused.
    const renamed = await request.post(api('rename'), {
      data: { path: `${dir}/hello.txt`, newName: 'greeting.txt' },
    });
    expect(((await renamed.json()) as { path: string }).path).toBe(`${dir}/greeting.txt`);
    expect(
      (
        await request.post(api('rename'), {
          data: { path: `${dir}/greeting.txt`, newName: 'big.bin' },
        })
      ).status(),
    ).toBe(409);

    // Names that are not one path component are refused before anything is touched.
    for (const bad of ['a/b', '..', '']) {
      expect((await put(bad, hello)).status(), `upload name ${JSON.stringify(bad)}`).toBe(400);
    }
    // A file that is not there is a 404, not a server error.
    expect(
      (await request.get(`${api('download')}?path=${encodeURIComponent(`${dir}/nope`)}`)).status(),
    ).toBe(404);

    // A directory with files in it goes only when asked recursively.
    // …and says why when it is not: 409, the directory is not empty — not a server error.
    expect((await request.post(api('delete'), { data: { path: dir } })).status()).toBe(409);
    expect(
      (await request.post(api('delete'), { data: { path: dir, recursive: true } })).status(),
    ).toBe(204);
    expect((await request.get(`${api('list')}?path=${encodeURIComponent(dir)}`)).status()).toBe(
      404,
    );
    // Never the start directory itself, whatever is asked.
    expect(
      (await request.post(api('delete'), { data: { path: home, recursive: true } })).status(),
    ).toBe(400);

    // Closed: the session is gone.
    expect((await request.delete(`/api/sftp/${sftpId}`)).status()).toBe(204);
    expect((await request.get(api('list'))).status()).toBe(404);
  } finally {
    if (before) {
      await request.put('/api/settings/host_key_verification_mode', { data: { value: before } });
    }
  }
});

test('an unknown session id is a 404 on every route', async ({ request }) => {
  const id = '00000000-0000-0000-0000-000000000000';
  expect((await request.get(`/api/sftp/${id}/list`)).status()).toBe(404);
  expect((await request.get(`/api/sftp/${id}/download?path=/etc/hostname`)).status()).toBe(404);
  expect(
    (await request.post(`/api/sftp/${id}/mkdir`, { data: { dir: '/tmp', name: 'x' } })).status(),
  ).toBe(404);
  expect((await request.delete(`/api/sftp/${id}`)).status()).toBe(404);
});

test("this computer's directory lists in the remote shape (local vault)", async ({ request }) => {
  const res = await request.get('/api/files/local/list');
  expect(res.ok(), await res.text()).toBeTruthy();
  const listing = (await res.json()) as { path: string; entries: { name: string; kind: string }[] };
  expect(listing.path).toMatch(/^\//);
  expect(Array.isArray(listing.entries)).toBeTruthy();
  expect((await request.get('/api/files/local/list?path=/definitely/not/here')).status()).toBe(404);
});

test('a cancelled transfer leaves nothing behind, not even its temporary file', async ({
  request,
}) => {
  const home = process.env.RITE_E2E_HOME ?? '/tmp/rite-e2e-home';
  const before = await hostKeyMode(request);
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  const big = `${home}/cancel-me-${Date.now()}.bin`;
  // 300 MB, sparse: long enough to cancel mid-way, nothing to write up front.
  const fd = openSync(big, 'w');
  ftruncateSync(fd, 300 * 1024 * 1024);
  closeSync(fd);
  try {
    const collection = await ensureCollection(request, 'e2e-sftp');
    const machine = await createMachine(request, collection, { name: `cancel-${Date.now()}` });
    const { sftpId, home: remoteHome } = await (
      await request.post('/api/sftp/open', { data: { connectionId: machine } })
    ).json();

    const started = await request.post('/api/transfers', {
      data: { from: { side: 'local', path: big }, to: { side: 'remote', sftpId, dir: remoteHome } },
    });
    expect(started.ok(), await started.text()).toBeTruthy();
    const { id } = await started.json();
    await new Promise((r) => setTimeout(r, 300));
    expect((await request.delete(`/api/transfers/${id}`)).status()).toBe(204);

    await expect
      .poll(
        async () => {
          const all = (await (await request.get('/api/transfers')).json()) as {
            id: string;
            state: string;
          }[];
          return all.find((t) => t.id === id)?.state;
        },
        { timeout: 20_000 },
      )
      .toBe('cancelled');
    const listing = (await (await request.get(`/api/sftp/${sftpId}/list`)).json()) as {
      entries: { name: string }[];
    };
    const name = big.split('/').pop()!;
    expect(listing.entries.map((e) => e.name)).not.toContain(name);
    expect(listing.entries.map((e) => e.name)).not.toContain(`.${name}.rite-part`);
    await request.delete(`/api/sftp/${sftpId}`);
  } finally {
    rmSync(big, { force: true });
    if (before)
      await request.put('/api/settings/host_key_verification_mode', { data: { value: before } });
  }
});
