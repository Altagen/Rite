import { test, expect, type APIRequestContext } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import {
  openSync,
  ftruncateSync,
  closeSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  symlinkSync,
  mkdtempSync,
} from 'node:fs';
import { basename, join } from 'node:path';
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
  // A directory of its own, created by mkdtemp: a fixed path under /tmp is one another
  // user could have planted a link at first.
  const dir = mkdtempSync(join(home, 'cancel-'));
  const big = join(dir, `cancel-me-${Date.now()}.bin`);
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
    rmSync(dir, { recursive: true, force: true });
    if (before)
      await request.put('/api/settings/host_key_verification_mode', { data: { value: before } });
  }
});

test('a move: a rename on one machine, a copy then a delete between two, the original kept when cancelled', async ({
  request,
}) => {
  const home = process.env.RITE_E2E_HOME ?? '/tmp/rite-e2e-home';
  const before = await hostKeyMode(request);
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  const stamp = Date.now();
  const a = mkdtempSync(join(home, 'move-a-'));
  const b = mkdtempSync(join(home, 'move-b-'));
  try {
    const transfer = (data: object) => request.post('/api/transfers', { data });
    const waitDone = async (id: string) =>
      expect
        .poll(
          async () =>
            (
              (await (await request.get('/api/transfers')).json()) as {
                id: string;
                state: string;
              }[]
            ).find((t) => t.id === id)?.state,
          { timeout: 20_000 },
        )
        .toMatch(/done|failed|cancelled/);

    // This computer to itself: a rename, answered at once, no transfer to follow.
    writeFileSync(`${a}/note.txt`, 'moved locally\n');
    const local = await transfer({
      from: { side: 'local', path: `${a}/note.txt` },
      to: { side: 'local', dir: b },
      mode: 'move',
    });
    expect(local.ok(), await local.text()).toBeTruthy();
    expect(await local.json()).toEqual({ moved: true, path: `${b}/note.txt` });
    expect(existsSync(`${a}/note.txt`)).toBe(false);
    expect(readFileSync(`${b}/note.txt`, 'utf8')).toBe('moved locally\n');

    // A folder cannot go into itself; the home directory does not move at all.
    mkdirSync(`${a}/tree/inner`, { recursive: true });
    expect(
      (
        await transfer({
          from: { side: 'local', path: `${a}/tree` },
          to: { side: 'local', dir: `${a}/tree/inner` },
          mode: 'move',
        })
      ).status(),
    ).toBe(400);

    const collection = await ensureCollection(request, 'e2e-sftp');
    const machine = await createMachine(request, collection, { name: `move-${stamp}` });
    const open = async () =>
      (await (
        await request.post('/api/sftp/open', { data: { connectionId: machine } })
      ).json()) as {
        sftpId: string;
        home: string;
      };
    const one = await open();
    const two = await open();
    expect(
      (
        await transfer({
          from: { side: 'remote', sftpId: one.sftpId, path: one.home },
          to: { side: 'remote', sftpId: two.sftpId, dir: '/tmp' },
          mode: 'move',
        })
      ).status(),
    ).toBe(400);

    // This computer to the machine: a copy, then the original goes.
    writeFileSync(`${a}/cross.txt`, 'across machines\n');
    const cross = await transfer({
      from: { side: 'local', path: `${a}/cross.txt` },
      to: { side: 'remote', sftpId: one.sftpId, dir: one.home },
      mode: 'move',
    });
    const { id } = await cross.json();
    expect(id).toBeTruthy();
    await waitDone(id);
    expect(existsSync(`${a}/cross.txt`)).toBe(false);
    const read = async (path: string) =>
      (
        await (
          await request.get(`/api/sftp/${one.sftpId}/download?path=${encodeURIComponent(path)}`)
        ).body()
      ).toString();
    expect(await read(`${one.home}/cross.txt`)).toBe('across machines\n');

    // The same machine through two sessions: a rename again, not a copy.
    const dirName = `move-dir-${stamp}`;
    await request.post(`/api/sftp/${one.sftpId}/mkdir`, { data: { dir: one.home, name: dirName } });
    const same = await transfer({
      from: { side: 'remote', sftpId: one.sftpId, path: `${one.home}/cross.txt` },
      to: { side: 'remote', sftpId: two.sftpId, dir: `${one.home}/${dirName}` },
      mode: 'move',
    });
    expect(await same.json()).toEqual({ moved: true, path: `${one.home}/${dirName}/cross.txt` });
    expect(await read(`${one.home}/${dirName}/cross.txt`)).toBe('across machines\n');

    // Cancelled half-way: nothing removed from where it came from.
    const big = `${a}/big-${stamp}.bin`;
    const fd = openSync(big, 'w');
    ftruncateSync(fd, 300 * 1024 * 1024);
    closeSync(fd);
    const slow = await transfer({
      from: { side: 'local', path: big },
      to: { side: 'remote', sftpId: one.sftpId, dir: one.home },
      mode: 'move',
    });
    const slowId = (await slow.json()).id as string;
    await new Promise((r) => setTimeout(r, 300));
    await request.delete(`/api/transfers/${slowId}`);
    await waitDone(slowId);
    expect(existsSync(big)).toBe(true);

    await request.post(`/api/sftp/${one.sftpId}/delete`, {
      data: { path: `${one.home}/${dirName}`, recursive: true },
    });
    for (const s of [one, two]) await request.delete(`/api/sftp/${s.sftpId}`);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
    if (before)
      await request.put('/api/settings/host_key_verification_mode', { data: { value: before } });
  }
});

test('a folder of many files travels as one tar.gz stream, both ways and machine to machine', async ({
  request,
}) => {
  const home = process.env.RITE_E2E_HOME ?? '/tmp/rite-e2e-home';
  const before = await hostKeyMode(request);
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  const stamp = Date.now();
  const src = mkdtempSync(join(home, 'tree-'));
  const tree = basename(src);
  const back = mkdtempSync(join(home, 'back-'));
  mkdirSync(`${src}/nested/deeper`, { recursive: true });
  for (let i = 0; i < 250; i++) writeFileSync(`${src}/f-${i}.txt`, `file ${i}\n`);
  writeFileSync(`${src}/nested/deeper/end.txt`, 'the end\n');
  try {
    const collection = await ensureCollection(request, 'e2e-sftp');
    const machine = await createMachine(request, collection, { name: `tar-${stamp}` });
    const open = async () =>
      (await (
        await request.post('/api/sftp/open', { data: { connectionId: machine } })
      ).json()) as {
        sftpId: string;
        home: string;
      };
    const one = await open();
    const two = await open();
    type View = { id: string; state: string; archive: boolean; error: string | null };
    const finished = async (id: string) => {
      let view: View | undefined;
      await expect
        .poll(
          async () => {
            view = ((await (await request.get('/api/transfers')).json()) as View[]).find(
              (t) => t.id === id,
            );
            return view?.state;
          },
          { timeout: 30_000 },
        )
        .toMatch(/done|failed|cancelled/);
      return view!;
    };
    const start = async (data: object) => {
      const res = await request.post('/api/transfers', { data });
      expect(res.ok(), await res.text()).toBeTruthy();
      return (await res.json()).id as string;
    };
    const names = async (sftpId: string, path: string) =>
      (
        (await (
          await request.get(`/api/sftp/${sftpId}/list?path=${encodeURIComponent(path)}`)
        ).json()) as {
          entries: { name: string }[];
        }
      ).entries.map((e) => e.name);
    const read = async (sftpId: string, path: string) =>
      (
        await (
          await request.get(`/api/sftp/${sftpId}/download?path=${encodeURIComponent(path)}`)
        ).body()
      ).toString();

    // To the machine: 251 files, so an archive without asking; every file there, no staging left.
    const up = await finished(
      await start({
        from: { side: 'local', path: src },
        to: { side: 'remote', sftpId: one.sftpId, dir: one.home },
      }),
    );
    expect(up.state, up.error ?? '').toBe('done');
    expect(up.archive).toBe(true);
    expect((await names(one.sftpId, `${one.home}/${tree}`)).length).toBe(251);
    expect(await read(one.sftpId, `${one.home}/${tree}/nested/deeper/end.txt`)).toBe('the end\n');
    expect((await names(one.sftpId, one.home)).filter((n) => n.startsWith('.rite-part-'))).toEqual(
      [],
    );

    // Back to this computer, unpacked as it arrives.
    const down = await finished(
      await start({
        from: { side: 'remote', sftpId: one.sftpId, path: `${one.home}/${tree}` },
        to: { side: 'local', dir: back },
      }),
    );
    expect(down.state, down.error ?? '').toBe('done');
    expect(down.archive).toBe(true);
    expect(readFileSync(`${back}/${tree}/f-249.txt`, 'utf8')).toBe('file 249\n');
    expect(readFileSync(`${back}/${tree}/nested/deeper/end.txt`, 'utf8')).toBe('the end\n');

    // Machine to machine, asked for: one tar -c piped into one tar -x, under a kept name.
    const across = await finished(
      await start({
        from: { side: 'remote', sftpId: one.sftpId, path: `${one.home}/${tree}` },
        to: { side: 'remote', sftpId: two.sftpId, dir: one.home },
        archive: true,
        onConflict: 'keepBoth',
      }),
    );
    expect(across.state, across.error ?? '').toBe('done');
    expect(await read(two.sftpId, `${one.home}/${tree} (1)/f-0.txt`)).toBe('file 0\n');

    // Replace merges into the folder that is there, as a copy does.
    writeFileSync(`${src}/f-0.txt`, 'changed\n');
    writeFileSync(`${src}/only-new.txt`, 'new\n');
    const merged = await finished(
      await start({
        from: { side: 'local', path: src },
        to: { side: 'remote', sftpId: one.sftpId, dir: one.home },
        onConflict: 'replace',
        archive: true,
      }),
    );
    expect(merged.state, merged.error ?? '').toBe('done');
    expect(await read(one.sftpId, `${one.home}/${tree}/f-0.txt`)).toBe('changed\n');
    expect(await read(one.sftpId, `${one.home}/${tree}/only-new.txt`)).toBe('new\n');
    expect(await read(one.sftpId, `${one.home}/${tree}/f-1.txt`)).toBe('file 1\n');

    // An archive needs a machine on one side.
    expect(
      (
        await request.post('/api/transfers', {
          data: {
            from: { side: 'local', path: src },
            to: { side: 'local', dir: back },
            archive: true,
            onConflict: 'keepBoth',
          },
        })
      ).status(),
    ).toBe(400);

    // Cancelled mid-stream: neither the folder nor its staging is left on the machine.
    writeFileSync(`${src}/noise.bin`, randomBytes(64 * 1024 * 1024));
    const slow = await start({
      from: { side: 'local', path: src },
      to: { side: 'remote', sftpId: one.sftpId, dir: one.home },
      archive: true,
      onConflict: 'keepBoth',
    });
    await new Promise((r) => setTimeout(r, 400));
    await request.delete(`/api/transfers/${slow}`);
    expect((await finished(slow)).state).toBe('cancelled');
    const left = await names(one.sftpId, one.home);
    expect(left.filter((n) => n.startsWith('.rite-part-'))).toEqual([]);
    expect(left).not.toContain(`${tree} (2)`);

    for (const n of [tree, `${tree} (1)`])
      await request.post(`/api/sftp/${one.sftpId}/delete`, {
        data: { path: `${one.home}/${n}`, recursive: true },
      });
    for (const s of [one, two]) await request.delete(`/api/sftp/${s.sftpId}`);
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(back, { recursive: true, force: true });
    if (before)
      await request.put('/api/settings/host_key_verification_mode', { data: { value: before } });
  }
});

test('hostile names and links: no command runs from a name, and a link is refused rather than moved', async ({
  request,
}) => {
  const home = process.env.RITE_E2E_HOME ?? '/tmp/rite-e2e-home';
  const before = await hostKeyMode(request);
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  const stamp = Date.now();
  // Quotes, a command substitution, a separator and an option-looking start: every way a
  // name could leave the quoting of the `tar` line run on the machine.
  const evil = `-x it's $(touch pwned-${stamp}) ; touch pwned2-${stamp}`;
  // The hostile name inside a directory of our own (mkdtemp), the name itself unchanged.
  const parent = mkdtempSync(join(home, 'evil-'));
  const src = join(parent, evil);
  const link = join(parent, `link-${stamp}`);
  mkdirSync(src);
  writeFileSync(`${src}/inside.txt`, 'inside\n');
  symlinkSync('/etc', link);
  try {
    const collection = await ensureCollection(request, 'e2e-sftp');
    const machine = await createMachine(request, collection, { name: `evil-${stamp}` });
    const { sftpId, home: remoteHome } = (await (
      await request.post('/api/sftp/open', { data: { connectionId: machine } })
    ).json()) as { sftpId: string; home: string };

    // As an archive, both ways: the name arrives whole and nothing else happens.
    const up = await request.post('/api/transfers', {
      data: {
        from: { side: 'local', path: src },
        to: { side: 'remote', sftpId, dir: remoteHome },
        archive: true,
      },
    });
    expect(up.ok(), await up.text()).toBeTruthy();
    const id = (await up.json()).id as string;
    await expect
      .poll(
        async () =>
          (
            (await (await request.get('/api/transfers')).json()) as { id: string; state: string }[]
          ).find((t) => t.id === id)?.state,
        { timeout: 20_000 },
      )
      .toBe('done');
    const names = (
      (await (await request.get(`/api/sftp/${sftpId}/list`)).json()) as {
        entries: { name: string }[];
      }
    ).entries.map((e) => e.name);
    expect(names).toContain(evil);
    expect(names.filter((n) => n.startsWith('pwned'))).toEqual([]);
    const inside = await request.get(
      `/api/sftp/${sftpId}/download?path=${encodeURIComponent(`${remoteHome}/${evil}/inside.txt`)}`,
    );
    expect((await inside.body()).toString()).toBe('inside\n');

    // A link as the item: refused, and still there — never moved into nothing.
    const moved = await request.post('/api/transfers', {
      data: {
        from: { side: 'local', path: link },
        to: { side: 'remote', sftpId, dir: remoteHome },
        mode: 'move',
      },
    });
    expect(moved.status()).toBe(400);
    expect(existsSync(link)).toBe(true);

    await request.post(`/api/sftp/${sftpId}/delete`, {
      data: { path: `${remoteHome}/${evil}`, recursive: true },
    });
    await request.delete(`/api/sftp/${sftpId}`);
  } finally {
    rmSync(parent, { recursive: true, force: true });
    if (before)
      await request.put('/api/settings/host_key_verification_mode', { data: { value: before } });
  }
});
