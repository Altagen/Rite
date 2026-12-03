import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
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
    const localDir = `${E2E_HOME}/files-e2e-${stamp}`;
    mkdirSync(localDir, { recursive: true });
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
    await row(localPane(page), `files-e2e-${stamp}`).dblclick();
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
    await remotePane(page).getByTestId('files-send-to').click();
    await remotePane(page)
      .getByRole('button', { name: /This computer/ })
      .click();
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
    await expect(panes(page)).toHaveCount(1, { timeout: 20_000 });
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

    const folder = `bundle-${stamp}`;
    mkdirSync(`${E2E_HOME}/${folder}/sub`, { recursive: true });
    writeFileSync(`${E2E_HOME}/${folder}/a.txt`, 'aaa\n');
    writeFileSync(`${E2E_HOME}/${folder}/sub/b.txt`, 'bbbb\n');

    await asDesktop(page);
    await openFiles(page, machine);
    await expect(remotePane(page).getByTestId('files-path')).toContainText('home', {
      timeout: 20_000,
    });
    await expect(row(localPane(page), folder)).toBeVisible();

    // Send the folder to the machine: the panel follows it to the end.
    await row(localPane(page), folder).click();
    await localPane(page).getByTestId('files-send-to').click();
    await localPane(page)
      .getByRole('button', { name: new RegExp(machine) })
      .click();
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
    await localPane(page)
      .getByRole('button', { name: new RegExp(machine) })
      .click();
    await expect(localPane(page).getByTestId('files-conflict')).toBeVisible();
    await localPane(page).getByRole('button', { name: 'Keep both' }).click();
    await expect(row(remotePane(page), `${folder} (1)`)).toBeVisible({ timeout: 20_000 });

    for (const name of [folder, `${folder} (1)`]) {
      await request.post(`/api/sftp/${opened.sftpId}/delete`, {
        data: { path: `${opened.home}/${name}`, recursive: true },
      });
    }
    await request.delete(`/api/sftp/${opened.sftpId}`);
    rmSync(`${E2E_HOME}/${folder}`, { recursive: true });
  });
});
