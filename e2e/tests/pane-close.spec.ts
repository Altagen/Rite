import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { createMachine, ensureCollection } from './support/localVault';

/**
 * Closing a pane ends what it held, whichever way it was closed.
 *
 * The keyboard and the palette used to drop the pane from the tree and leave its shell
 * running on the server, while the header's cross ended it: two close paths, one of them
 * releasing nothing. The proof is on the server's side: the session list (`/api/terminal`)
 * no longer names the pane's shell, and a files pane's SFTP id no longer answers.
 *
 * Counted against the sessions THIS test opened, so whatever earlier specs left running
 * does not move the numbers.
 */
const terms = (page: Page) => page.locator('.xterm');
const tabs = (page: Page) => page.getByTestId('tab');

async function sessions(request: APIRequestContext): Promise<string[]> {
  const res = await request.get('/api/terminal');
  expect(res.ok(), 'the session list answers').toBeTruthy();
  return (await res.json()) as string[];
}

/**
 * The screens the terminal pool still keeps. The diagnostics preference puts the pool on
 * the page's global scope; a closed pane's screen has to leave it with the session.
 */
async function pooled(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    (
      window as unknown as { __RITE_DIAG__: { pool: { getAllSessionIds(): string[] } } }
    ).__RITE_DIAG__.pool.getAllSessionIds(),
  );
}

/** A new tab split in two: two local shells this test owns, and the ids it can follow. */
async function twoPanes(page: Page, request: APIRequestContext) {
  const baseline = new Set(await sessions(request));
  await page.addInitScript(() => localStorage.setItem('rite.terminalDiag', '1'));
  await page.goto('/');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(terms(page).first()).toBeVisible({ timeout: 15_000 });
  await terms(page).first().click();
  await page.keyboard.press('Control+Shift+H');
  await expect(terms(page)).toHaveCount(2, { timeout: 20_000 });
  const mine = async () => (await sessions(request)).filter((id) => !baseline.has(id));
  await expect.poll(async () => (await mine()).length, { timeout: 20_000 }).toBe(2);
  const opened = await mine();
  await expect
    .poll(async () => (await pooled(page)).filter((id) => opened.includes(id)))
    .toHaveLength(2);
  /** How many of this test's shells the server still holds, and the pool's screens of them. */
  return async () => {
    const server = (await sessions(request)).filter((id) => opened.includes(id)).length;
    const screens = (await pooled(page)).filter((id) => opened.includes(id)).length;
    return server === screens ? server : `server ${server}, pool ${screens}`;
  };
}

test('Ctrl+Shift+W ends the pane’s shell on the server', async ({ page, request }) => {
  const alive = await twoPanes(page, request);
  await terms(page).nth(1).click();
  await page.keyboard.press('Control+Shift+W');
  await expect(terms(page)).toHaveCount(1);
  await expect.poll(alive, { timeout: 15_000 }).toBe(1);

  // The last pane closes its tab, and its shell with it.
  await terms(page).first().click();
  await page.keyboard.press('Control+Shift+W');
  await expect.poll(alive, { timeout: 15_000 }).toBe(0);
});

test('the palette’s Close pane ends the shell too', async ({ page, request }) => {
  const alive = await twoPanes(page, request);
  await terms(page).nth(1).click();
  await page.keyboard.press('Control+Shift+Space');
  await page.getByTestId('palette-input').fill('close pane');
  await expect(page.getByTestId('palette-row').first()).toContainText('Close pane');
  await page.keyboard.press('Enter');
  await expect(terms(page)).toHaveCount(1);
  await expect.poll(alive, { timeout: 15_000 }).toBe(1);
});

test('the header’s cross ends the shell, once', async ({ page, request }) => {
  const alive = await twoPanes(page, request);
  await page.getByTitle('Close terminal').nth(1).click();
  await expect(terms(page)).toHaveCount(1);
  await expect.poll(alive, { timeout: 15_000 }).toBe(1);
});

test('closing a tab ends every shell it held', async ({ page, request }) => {
  const alive = await twoPanes(page, request);
  const count = await tabs(page).count();
  await tabs(page).last().hover();
  await tabs(page).last().getByTitle('Close tab (2 terminals)').click();
  await page.getByRole('button', { name: 'Close All' }).click();
  await expect(tabs(page)).toHaveCount(count - 1);
  await expect.poll(alive, { timeout: 15_000 }).toBe(0);
});

test('a pane that only moves keeps its shell: zoom, swap and detach', async ({ page, request }) => {
  const alive = await twoPanes(page, request);
  const settle = async () => {
    // A release is asynchronous: give a wrong one the time to land before counting.
    await page.waitForTimeout(1_000);
    expect(await alive()).toBe(2);
  };

  await terms(page).nth(0).click();
  await page.keyboard.press('Control+Shift+Enter');
  await expect(terms(page)).toHaveCount(1);
  await page.keyboard.press('Control+Shift+Enter');
  await expect(terms(page)).toHaveCount(2);
  await settle();

  await terms(page).nth(0).click();
  await page.keyboard.press('Control+Shift+Space');
  await page.getByTestId('palette-input').fill('swap with the pane on the right');
  await expect(page.getByTestId('palette-row')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(terms(page)).toHaveCount(2);
  await settle();

  const count = await tabs(page).count();
  await page.getByTitle('Detach to new tab').nth(1).click();
  await expect(tabs(page)).toHaveCount(count + 1);
  await settle();
});

test('closing a files pane closes its SFTP session', async ({ page, request }) => {
  const before = await request.get('/api/settings/host_key_verification_mode');
  const mode = before.ok() ? ((await before.json()).value as string | null) : null;
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  try {
    const machine = `close-files-${Date.now()}`;
    const collection = await ensureCollection(request, 'e2e-files');
    await createMachine(request, collection, { name: machine });

    const opened = page.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/api\/sftp\/open$/.test(r.url()),
    );
    await page.goto('/');
    await page.getByText(machine, { exact: true }).first().click();
    await page.getByTestId('dash-files').click();
    const { sftpId } = (await (await opened).json()) as { sftpId: string };
    const remote = page.locator('[data-testid="files-pane"][data-side="remote"]');
    await expect(remote.getByTestId('files-path')).toContainText('home', { timeout: 20_000 });
    expect((await request.get(`/api/sftp/${sftpId}/list`)).ok()).toBeTruthy();

    await remote.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(remote).toHaveCount(0);
    await expect
      .poll(async () => (await request.get(`/api/sftp/${sftpId}/list`)).ok(), { timeout: 15_000 })
      .toBe(false);
  } finally {
    if (mode)
      await request.put('/api/settings/host_key_verification_mode', { data: { value: mode } });
  }
});
