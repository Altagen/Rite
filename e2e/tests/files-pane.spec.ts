import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ensureCollection, createMachine } from './support/localVault';

/**
 * The files pane (ADR 0034), driven through the screen against the SSH harness.
 *
 * On the desktop, "Files" on a machine opens this computer and the machine side by side;
 * a row dragged from one pane lands in the directory the other shows, and "Send to" does
 * the same from a menu. In a browser there is no local side, and a file comes from the
 * page's own picker.
 *
 * The server the suite runs (`e2e/serve.sh`) has its HOME at RITE_E2E_HOME, so "this
 * computer" is that directory here — written by this test, nowhere real.
 */
const E2E_HOME = process.env.RITE_E2E_HOME ?? '/tmp/rite-e2e-home';

const panes = (page: Page) => page.getByTestId('files-pane');
const remotePane = (page: Page) => page.locator('[data-testid="files-pane"][data-side="remote"]');
const localPane = (page: Page) => page.locator('[data-testid="files-pane"][data-side="local"]');
const row = (pane: ReturnType<typeof remotePane>, name: string) =>
  pane.locator(`[data-testid="files-row"][data-name="${name}"]`);

async function withAcceptedHostKeys<T>(api: APIRequestContext, run: () => Promise<T>): Promise<T> {
  const res = await api.get('/api/settings/host_key_verification_mode');
  const before = res.ok() ? ((await res.json()).value as string | null) : null;
  await api.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  try {
    return await run();
  } finally {
    if (before)
      await api.put('/api/settings/host_key_verification_mode', { data: { value: before } });
  }
}

async function asDesktop(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { __RITE_TOKEN__?: string }).__RITE_TOKEN__ = 'e2e-native';
  });
}

async function openFiles(page: Page, machineName: string) {
  await page.goto('/');
  const item = page.getByText(machineName, { exact: true }).first();
  await expect(item).toBeVisible({ timeout: 15_000 });
  await item.click(); // single click: the machine's dashboard
  await page.getByTestId('dash-files').click();
}

/** From the machine row's own Files button: a dashboard would start probes, which ask first. */
async function openFilesFromRow(page: Page, machineName: string) {
  await page.goto('/');
  await page
    .getByText(machineName, { exact: true })
    .locator('xpath=ancestor::*[.//*[@data-testid="lib-files"]][1]')
    .getByTestId('lib-files')
    .click();
}

test('desktop: this computer and the machine side by side, a drag and a send between them', async ({
  page,
  request,
}) => {
  await withAcceptedHostKeys(request, async () => {
    const stamp = Date.now();
    const machine = `files-${stamp}`;
    const collection = await ensureCollection(request, 'e2e-files');
    await createMachine(request, collection, { name: machine });

    // Something on "this computer" to send.
    // mkdtemp, not a fixed path under /tmp another user could have planted a link at.
    const localDir = mkdtempSync(join(E2E_HOME, 'files-e2e-'));
    writeFileSync(`${localDir}/from-local.txt`, 'made on this computer\n');

    await asDesktop(page);
    await openFiles(page, machine);
    await expect(panes(page)).toHaveCount(2, { timeout: 20_000 });
    await expect(localPane(page).getByTestId('files-title')).toHaveText('This computer');
    await expect(remotePane(page).getByTestId('files-title')).toHaveText(machine);
    await expect(remotePane(page).getByTestId('files-path')).toContainText('home', {
      timeout: 20_000,
    });

    // A folder on the machine, made in place, then entered.
    const remoteDir = `rite-ui-${stamp}`;
    await remotePane(page).getByRole('button', { name: 'New folder' }).click();
    await remotePane(page).getByTestId('files-name-input').fill(remoteDir);
    await remotePane(page).getByTestId('files-name-input').press('Enter');
    await expect(row(remotePane(page), remoteDir)).toBeVisible();
    await row(remotePane(page), remoteDir).dblclick();
    await expect(remotePane(page).getByTestId('files-path')).toContainText(remoteDir);

    // The local pane opens at this computer's home; the file is one folder down.
    await expect(localPane(page).getByTestId('files-path')).toContainText('rite-e2e-home');
    await row(localPane(page), basename(localDir)).dblclick();
    await expect(row(localPane(page), 'from-local.txt')).toBeVisible();

    // Drag the local file onto the machine's pane: it lands in the directory shown.
    await row(localPane(page), 'from-local.txt').dragTo(remotePane(page).getByTestId('files-list'));
    await expect(remotePane(page).getByTestId('files-status')).toHaveAttribute(
      'data-status',
      'done',
      {
        timeout: 20_000,
      },
    );
    await expect(row(remotePane(page), 'from-local.txt')).toBeVisible();

    // And back the other way through "Send to", under a name that is not taken here.
    await row(remotePane(page), 'from-local.txt').click();
    await remotePane(page).getByRole('button', { name: 'Rename' }).click();
    await remotePane(page).getByTestId('files-name-input').fill('round-trip.txt');
    await remotePane(page).getByTestId('files-name-input').press('Enter');
    await row(remotePane(page), 'round-trip.txt').click();
    // One pane across: the button names it and copies there at once.
    await expect(remotePane(page).getByTestId('files-send-to')).toHaveText(/Copy to This computer/);
    await remotePane(page).getByTestId('files-send-to').click();
    await expect(row(localPane(page), 'round-trip.txt')).toBeVisible({ timeout: 20_000 });
    expect(readFileSync(`${localDir}/round-trip.txt`, 'utf8')).toBe('made on this computer\n');

    // The machine's folder goes, with what is in it.
    await remotePane(page).getByRole('button', { name: 'Parent folder' }).click();
    await row(remotePane(page), remoteDir).click();
    await remotePane(page).getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(row(remotePane(page), remoteDir)).toHaveCount(0);

    if (existsSync(localDir)) rmSync(localDir, { recursive: true });
  });
});

test('browser: the machine alone, and a file from the page picker', async ({ page, request }) => {
  await withAcceptedHostKeys(request, async () => {
    const machine = `files-web-${Date.now()}`;
    const collection = await ensureCollection(request, 'e2e-files');
    await createMachine(request, collection, { name: machine });

    await openFiles(page, machine);
    // No local side in a browser: the other pane offers the machines to pick from.
    await expect(panes(page)).toHaveCount(2, { timeout: 20_000 });
    await expect(page.locator('[data-testid="files-pane"][data-side="pick"]')).toHaveCount(1);
    await expect(remotePane(page).getByTestId('files-path')).toContainText('home', {
      timeout: 20_000,
    });

    const name = `picked-${Date.now()}.txt`;
    await remotePane(page)
      .getByTestId('files-upload-input')
      .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('from the picker\n') });
    await expect(row(remotePane(page), name)).toBeVisible({ timeout: 20_000 });

    await row(remotePane(page), name).click();
    await remotePane(page).getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(row(remotePane(page), name)).toHaveCount(0);
  });
});

test('an unknown host key: the pane waits, the modal trusts it, the pane opens alone', async ({
  page,
  request,
}) => {
  // Strict mode, and an address no other spec reaches the harness by, so the key is unknown.
  const before = await request.get('/api/settings/host_key_verification_mode');
  const mode = before.ok() ? ((await before.json()).value as string | null) : null;
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'strict' } });
  try {
    const machine = `files-strict-${Date.now()}`;
    const collection = await ensureCollection(request, 'e2e-files');
    await createMachine(request, collection, { name: machine, hostname: '127.0.0.2' });

    await openFilesFromRow(page, machine);
    await expect(remotePane(page).getByTestId('files-open-error')).toContainText('host key', {
      timeout: 20_000,
    });
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('127.0.0.2:2222')).toBeVisible();
    await dialog.getByRole('button', { name: /trust & connect/i }).click();

    await expect(remotePane(page).getByTestId('files-path')).toContainText('home', {
      timeout: 20_000,
    });
    // The terminal retry is for a prompt the terminal raised: no shell opened here.
    await expect(page.locator('.xterm')).toHaveCount(0);
  } finally {
    if (mode)
      await request.put('/api/settings/host_key_verification_mode', { data: { value: mode } });
  }
});

test('a machine that keeps no password asks for it when its files open', async ({
  page,
  request,
}) => {
  await withAcceptedHostKeys(request, async () => {
    const machine = `files-ask-${Date.now()}`;
    const collection = await ensureCollection(request, 'e2e-files');
    await createMachine(request, collection, { name: machine, needsPassword: true });

    await openFilesFromRow(page, machine);
    const prompt = page.getByTestId('password-prompt');
    await expect(prompt).toBeVisible({ timeout: 20_000 });
    await expect(prompt).toContainText(machine);
    await page.getByTestId('password-input').fill('ritepass123');
    await page.getByTestId('password-submit').click();
    await expect(remotePane(page).getByTestId('files-path')).toContainText('home', {
      timeout: 20_000,
    });
  });
});

test("desktop: this computer's pane writes too — a folder made, renamed and removed", async ({
  page,
  request,
}) => {
  await withAcceptedHostKeys(request, async () => {
    const stamp = Date.now();
    const machine = `files-local-${stamp}`;
    const collection = await ensureCollection(request, 'e2e-files');
    await createMachine(request, collection, { name: machine });
    await asDesktop(page);
    await openFiles(page, machine);
    await expect(localPane(page).getByTestId('files-path')).toContainText('rite-e2e-home', {
      timeout: 20_000,
    });

    const made = `local-dir-${stamp}`;
    await localPane(page).getByRole('button', { name: 'New folder' }).click();
    await localPane(page).getByTestId('files-name-input').fill(made);
    await localPane(page).getByTestId('files-name-input').press('Enter');
    await expect(row(localPane(page), made)).toBeVisible();
    expect(existsSync(`${E2E_HOME}/${made}`)).toBeTruthy();

    await row(localPane(page), made).click();
    await localPane(page).getByRole('button', { name: 'Rename' }).click();
    await localPane(page).getByTestId('files-name-input').fill(`${made}-renamed`);
    await localPane(page).getByTestId('files-name-input').press('Enter');
    await expect(row(localPane(page), `${made}-renamed`)).toBeVisible();
    expect(existsSync(`${E2E_HOME}/${made}-renamed`)).toBeTruthy();

    await row(localPane(page), `${made}-renamed`).click();
    await localPane(page).getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(row(localPane(page), `${made}-renamed`)).toHaveCount(0);
    expect(existsSync(`${E2E_HOME}/${made}-renamed`)).toBeFalsy();
  });
});

test('desktop: a folder travels with what it holds, and a taken name asks once', async ({
  page,
  request,
}) => {
  await withAcceptedHostKeys(request, async () => {
    const stamp = Date.now();
    const machine = `files-dir-${stamp}`;
    const collection = await ensureCollection(request, 'e2e-files');
    const machineId = await createMachine(request, collection, { name: machine });

    const bundle = mkdtempSync(join(E2E_HOME, 'bundle-'));
    const folder = basename(bundle);
    mkdirSync(join(bundle, 'sub'));
    writeFileSync(join(bundle, 'a.txt'), 'aaa\n');
    writeFileSync(join(bundle, 'sub/b.txt'), 'bbbb\n');

    await asDesktop(page);
    await openFiles(page, machine);
    await expect(remotePane(page).getByTestId('files-path')).toContainText('home', {
      timeout: 20_000,
    });
    await expect(row(localPane(page), folder)).toBeVisible();

    // Send the folder to the machine: the panel follows it to the end.
    await row(localPane(page), folder).click();
    await localPane(page).getByTestId('files-send-to').click();
    const panel = page.getByTestId('transfers-panel');
    await expect(panel.locator('[data-testid="transfer-row"][data-state="done"]')).toHaveCount(1, {
      timeout: 20_000,
    });
    await expect(row(remotePane(page), folder)).toBeVisible();

    // What arrived, read back through the API: the whole tree, byte for byte.
    const opened = await (
      await request.post('/api/sftp/open', { data: { connectionId: machineId } })
    ).json();
    const read = async (p: string) =>
      (
        await (
          await request.get(`/api/sftp/${opened.sftpId}/download?path=${encodeURIComponent(p)}`)
        ).body()
      ).toString();
    expect(await read(`${opened.home}/${folder}/a.txt`)).toBe('aaa\n');
    expect(await read(`${opened.home}/${folder}/sub/b.txt`)).toBe('bbbb\n');

    // Again: the name is taken, the pane asks once; keeping both makes "folder (1)".
    await row(localPane(page), folder).click();
    await localPane(page).getByTestId('files-send-to').click();
    await expect(localPane(page).getByTestId('files-conflict')).toBeVisible();
    await localPane(page).getByRole('button', { name: 'Keep both' }).click();
    await expect(row(remotePane(page), `${folder} (1)`)).toBeVisible({ timeout: 20_000 });

    for (const name of [folder, `${folder} (1)`]) {
      await request.post(`/api/sftp/${opened.sftpId}/delete`, {
        data: { path: `${opened.home}/${name}`, recursive: true },
      });
    }
    await request.delete(`/api/sftp/${opened.sftpId}`);
    rmSync(bundle, { recursive: true });
  });
});

test('the Files button: a machine on each side, picked in place, and the actions of a file manager', async ({
  page,
  request,
}) => {
  await withAcceptedHostKeys(request, async () => {
    const stamp = Date.now();
    const left = `files-left-${stamp}`;
    const right = `files-right-${stamp}`;
    const collection = await ensureCollection(request, 'e2e-files');
    const rightId = await createMachine(request, collection, { name: right });
    await createMachine(request, collection, { name: left });

    await asDesktop(page);
    await page.goto('/');
    await page.getByTestId('toolbar-files').click();

    // This computer on the left, a list of machines on the right: one click opens one.
    await expect(panes(page)).toHaveCount(2);
    await expect(panes(page).nth(0)).toHaveAttribute('data-side', 'local');
    const pick = panes(page).nth(1);
    await expect(pick).toHaveAttribute('data-side', 'pick');
    await pick.getByTestId('files-source-search').fill(right);
    await pick.locator(`[data-testid="files-source"][data-name="${right}"]`).click();
    const R = panes(page).nth(1);
    await expect(R.getByTestId('files-title')).toHaveText(right);
    await expect(R.getByTestId('files-path')).toContainText('home', { timeout: 20_000 });

    // The left pane shows another machine instead, from its own header.
    const L = panes(page).nth(0);
    await L.getByTestId('files-source-button').click();
    await L.locator(`[data-testid="files-source"][data-name="${left}"]`).click();
    await expect(L).toHaveAttribute('data-side', 'remote');
    await expect(L.getByTestId('files-title')).toHaveText(left);
    await expect(L.getByTestId('files-path')).toContainText('home', { timeout: 20_000 });

    // A folder from the toolbar, then files inside it from the right-click menu.
    const work = `fm-${stamp}`;
    await R.getByTestId('files-mkdir').click();
    await R.getByTestId('files-name-input').fill(work);
    await R.getByTestId('files-name-input').press('Enter');
    await row(R, work).dblclick();
    await expect(R.getByTestId('files-path')).toContainText(work);
    for (const name of ['a.txt', 'b.txt', 'c.log']) {
      await R.getByTestId('files-list').click({ button: 'right', position: { x: 10, y: 200 } });
      await page.getByTestId('files-menu-touch').click();
      await R.getByTestId('files-name-input').fill(name);
      await R.getByTestId('files-name-input').press('Enter');
      await expect(row(R, name)).toBeVisible();
    }

    // Permissions, from the menu: 600, read back from the machine.
    await row(R, 'a.txt').click({ button: 'right' });
    await page.getByTestId('files-menu-permissions').click();
    await R.getByTestId('files-permissions-octal').fill('600');
    await R.getByRole('button', { name: 'Apply' }).click();
    const opened = await (
      await request.post('/api/sftp/open', { data: { connectionId: rightId } })
    ).json();
    const listed = (await (
      await request.get(
        `/api/sftp/${opened.sftpId}/list?path=${encodeURIComponent(`${opened.home}/${work}`)}`,
      )
    ).json()) as { entries: { name: string; permissions: number }[] };
    expect((listed.entries.find((e) => e.name === 'a.txt')!.permissions & 0o777).toString(8)).toBe(
      '600',
    );

    // The filter narrows the folder; Escape gives it all back.
    await R.getByTestId('files-filter-toggle').click();
    await R.getByTestId('files-filter').fill('.txt');
    await expect(R.getByTestId('files-row')).toHaveCount(2);
    await R.getByTestId('files-filter').press('Escape');
    await expect(R.getByTestId('files-row')).toHaveCount(3);

    // Two picked with Ctrl, copied across in one go: the button names the other pane.
    await row(R, 'a.txt').click();
    await row(R, 'b.txt').click({ modifiers: ['Control'] });
    await expect(R.getByTestId('files-actions')).toContainText('2 selected');
    await expect(R.getByTestId('files-send-to')).toHaveText(new RegExp(`Copy to ${left}`));
    await R.getByTestId('files-send-to').click();
    await expect(row(L, 'a.txt')).toBeVisible({ timeout: 20_000 });
    await expect(row(L, 'b.txt')).toBeVisible();

    // Back where it came from, then forward again.
    await R.getByTestId('files-back').click();
    await expect(row(R, work)).toBeVisible();
    await R.getByTestId('files-forward').click();
    await expect(row(R, 'c.log')).toBeVisible();

    // The keyboard: Ctrl+A then Delete, one question for all three.
    await row(R, 'c.log').click();
    await R.getByTestId('files-list').press('Control+a');
    await expect(R.getByTestId('files-actions')).toContainText('3 selected');
    await R.getByTestId('files-list').press('Delete');
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(R.getByTestId('files-row')).toHaveCount(0);

    // Tidy the machine: the folder, and the two copies in the left pane's home.
    await request.post(`/api/sftp/${opened.sftpId}/delete`, {
      data: { path: `${opened.home}/${work}`, recursive: true },
    });
    for (const name of ['a.txt', 'b.txt'])
      await request.post(`/api/sftp/${opened.sftpId}/delete`, {
        data: { path: `${opened.home}/${name}` },
      });
    await request.delete(`/api/sftp/${opened.sftpId}`);
  });
});

test('one side split into several machines, and a machine view laid over the panes hides them', async ({
  page,
  request,
}) => {
  await withAcceptedHostKeys(request, async () => {
    const stamp = Date.now();
    const a = `split-a-${stamp}`;
    const b = `split-b-${stamp}`;
    const collection = await ensureCollection(request, 'e2e-files');
    await createMachine(request, collection, { name: a });
    await createMachine(request, collection, { name: b });

    // A row on "this computer" for the step below. The home is empty on a fresh machine
    // and after /tmp is cleared; this test used to pass on what earlier runs had left.
    const localDir = mkdtempSync(join(E2E_HOME, 'split-e2e-'));

    await asDesktop(page);
    await page.goto('/');
    await page.getByTestId('toolbar-files').click();
    await expect(panes(page)).toHaveCount(2);

    // The right side picks a machine, then splits: the new pane waits for its own source.
    const right = panes(page).nth(1);
    await right.locator(`[data-testid="files-source"][data-name="${a}"]`).click();
    await expect(panes(page).nth(1).getByTestId('files-path')).toContainText('home', {
      timeout: 20_000,
    });
    await panes(page).nth(1).getByTestId('files-split-down').click();
    await expect(panes(page)).toHaveCount(3);
    const fresh = page.locator('[data-testid="files-pane"][data-side="pick"]');
    await expect(fresh).toHaveCount(1);
    await fresh.locator(`[data-testid="files-source"][data-name="${b}"]`).click();
    await expect(page.locator('[data-testid="files-pane"][data-side="remote"]')).toHaveCount(2);
    await expect(page.getByTestId('files-title')).toHaveText(['This computer', a, b]);

    // With two panes across, "Copy to" asks which one.
    await expect(panes(page).nth(0).getByTestId('files-row').first()).toBeVisible();

    // A machine's view over the tab: nothing of the panes may show through it — their
    // sticky headers used to, at the same z-index as the view and later in the page.
    const head = panes(page).nth(1).locator('thead');
    const box = (await head.boundingBox())!;
    await page.getByText(a, { exact: true }).first().click(); // the library row: its view
    await expect(page.getByTestId('dash-files')).toBeVisible();
    const through = await page.evaluate(
      ({ x, y }) => !!document.elementFromPoint(x, y)?.closest('[data-testid="files-pane"]'),
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    );
    expect(through).toBe(false);
    rmSync(localDir, { recursive: true, force: true });
  });
});

test('desktop: this computer twice, files moved from one folder to another — by the button and by a Shift drag', async ({
  page,
}) => {
  const from = mkdtempSync(join(E2E_HOME, 'move-from-'));
  const to = mkdtempSync(join(E2E_HOME, 'move-to-'));
  writeFileSync(`${from}/by-button.txt`, 'button\n');
  writeFileSync(`${from}/by-drag.txt`, 'drag\n');
  try {
    await asDesktop(page);
    await page.goto('/');
    await page.getByTestId('toolbar-files').click();
    await panes(page)
      .nth(1)
      .locator('[data-testid="files-source"][data-name="This computer"]')
      .click();
    const L = panes(page).nth(0);
    const R = panes(page).nth(1);
    for (const [pane, dir] of [
      [L, from],
      [R, to],
    ] as const) {
      await expect(pane.getByTestId('files-path')).toContainText('rite-e2e-home', {
        timeout: 20_000,
      });
      await row(pane, dir.split('/').pop()!).dblclick();
      await expect(pane.getByTestId('files-path')).toContainText(dir.split('/').pop()!);
    }

    // "Move to": gone from the left, there on the right, the same bytes on disk.
    await row(L, 'by-button.txt').click();
    await expect(L.getByTestId('files-move-to')).toHaveText(/Move to This computer/);
    await L.getByTestId('files-move-to').click();
    await expect(row(R, 'by-button.txt')).toBeVisible({ timeout: 20_000 });
    await expect(row(L, 'by-button.txt')).toHaveCount(0);
    expect(existsSync(`${from}/by-button.txt`)).toBe(false);
    expect(readFileSync(`${to}/by-button.txt`, 'utf8')).toBe('button\n');

    // A drag with Shift held moves too; without it, it would have copied.
    // As a hand does it: the drag starts, Shift goes down before letting go.
    const src = (await row(L, 'by-drag.txt').boundingBox())!;
    const dst = (await R.getByTestId('files-list').boundingBox())!;
    await page.mouse.move(src.x + 20, src.y + src.height / 2);
    await page.mouse.down();
    await page.mouse.move(src.x + 60, src.y + src.height / 2, { steps: 4 });
    await page.keyboard.down('Shift');
    await page.mouse.move(dst.x + dst.width / 2, dst.y + 120, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await expect(row(R, 'by-drag.txt')).toBeVisible({ timeout: 20_000 });
    await expect(row(L, 'by-drag.txt')).toHaveCount(0);
    expect(existsSync(`${from}/by-drag.txt`)).toBe(false);
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test('a machine declared SFTP opens the files view, not a terminal', async ({ page, request }) => {
  await withAcceptedHostKeys(request, async () => {
    const name = `sftp-only-${Date.now()}`;
    const collection = await ensureCollection(request, 'e2e-files');
    await createMachine(request, collection, { name, protocol: 'sftp' });
    // Connecting by double-click is a setting, off by default.
    await request.put('/api/settings/double_click_connect', { data: { value: 'true' } });

    await asDesktop(page);
    await page.goto('/');
    await page.getByText(name, { exact: true }).first().dblclick();
    await expect(remotePane(page).getByTestId('files-title')).toHaveText(name, { timeout: 20_000 });
    await expect(remotePane(page).getByTestId('files-path')).toContainText('home', {
      timeout: 20_000,
    });
    await expect(localPane(page)).toHaveCount(1);
    await expect(page.locator('.xterm')).toHaveCount(0);
  });
});

test('a layout opens files panes, a duplicated files tab keeps them, and the palette opens the view', async ({
  page,
  request,
}) => {
  await withAcceptedHostKeys(request, async () => {
    const machine = `layout-files-${Date.now()}`;
    const collection = await ensureCollection(request, 'e2e-files');
    await createMachine(request, collection, { name: machine });
    await request.put('/api/layouts', {
      data: {
        value:
          '[[layout]]\nname = "e2e-files-layout"\n\n' +
          '  [[layout.pane]]\n  tab = "e2e-files-tab"\n  kind = "files"\n\n' +
          `  [[layout.pane]]\n  kind = "files"\n  machine = "${machine}"\n  path = "/tmp"\n  split = "right"\n`,
      },
    });
    try {
      await asDesktop(page);
      await page.goto('/');
      await page.getByTestId('layouts-button').click();
      await page
        .getByRole('menu', { name: /Layouts/ })
        .getByText('e2e-files-layout', { exact: true })
        .click();

      // This computer, and the machine opened at the path the file asks for; no terminal.
      await expect(panes(page)).toHaveCount(2, { timeout: 20_000 });
      await expect(localPane(page)).toHaveCount(1);
      await expect(remotePane(page).getByTestId('files-title')).toHaveText(machine);
      await expect(remotePane(page).getByTestId('files-path')).toHaveText(/\/\s*tmp$/, {
        timeout: 20_000,
      });
      await expect(page.locator('.xterm')).toHaveCount(0);

      // Duplicated: the same two file browsers, not two shells.
      await page.getByText('e2e-files-tab', { exact: true }).click({ button: 'right' });
      await page.getByTestId('tab-menu-duplicate').click();
      await expect(page.getByText('e2e-files-tab', { exact: true })).toHaveCount(2);
      await expect(panes(page)).toHaveCount(2);
      await expect(remotePane(page).getByTestId('files-title')).toHaveText(machine, {
        timeout: 20_000,
      });
      await expect(page.locator('.xterm')).toHaveCount(0);

      // The palette finds the view by name.
      await page.keyboard.press('Control+Shift+Space');
      await page.getByTestId('palette-input').fill('files view');
      await page.keyboard.press('Enter');
      await expect(page.locator('[data-testid="files-pane"][data-side="pick"]')).toHaveCount(1);
    } finally {
      await request.put('/api/layouts', { data: { value: '' } });
    }
  });
});
