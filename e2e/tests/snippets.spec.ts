import { test, expect, type Page, type APIRequestContext } from '@playwright/test';

/**
 * The snippets library (0.3.2): the person's, not the device's — kept in the vault,
 * empty until filled, grouped by category, reached by a chord, and moved as a file.
 *
 * Every test starts from an empty document: the bench shares one vault.
 */

const reset = async (request: APIRequestContext) => {
  const r = await request.put('/api/snippets', { data: { value: '' } });
  expect(r.ok(), `resetting the library: ${r.status()}`).toBeTruthy();
};

const stored = async (request: APIRequestContext) => {
  const text = ((await (await request.get('/api/snippets')).json()) as { text: string }).text;
  return text
    ? (JSON.parse(text).snippets as { name: string; command: string; category?: string }[])
    : [];
};

/** The library by its chord, from wherever the page is. */
const openByChord = async (page: Page) => {
  await page.keyboard.press('Control+Shift+S');
  const dialog = page.getByRole('dialog', { name: 'Snippets' });
  await expect(dialog).toBeVisible();
  return dialog;
};

const fill = async (page: Page, name: string, command: string, category = '') => {
  const form = page.getByTestId('snip-form');
  await form.getByLabel('Name').fill(name);
  await form.getByLabel('Category').fill(category);
  await form.getByLabel(/Command/).fill(command);
};

test('empty by default, filled by hand, grouped by category, kept in the vault', async ({
  page,
  request,
}) => {
  await reset(request);
  await page.goto('/');
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });

  const dialog = await openByChord(page);
  // No example commands: a library is the person's own.
  await expect(dialog.getByTestId('snip-empty')).toBeVisible();
  // No pane is focused, so there is nothing to Run on; ⇉ still is.
  await expect(dialog).toContainText('No pane focused');

  await dialog.getByTestId('snip-new').click();
  await fill(page, 'ps', 'docker ps', 'docker');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.getByTestId('snip-new').click();
  await fill(page, 'disk', 'df -h');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.getByTestId('snip-new').click();
  await fill(page, 'images', 'docker images', 'Docker');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();

  // One group per category, folded, then the uncategorised last.
  await expect(dialog.locator('h3')).toHaveText(['docker', 'No category']);
  await expect(dialog.getByTitle('Run on this pane')).toHaveCount(0);

  // Search reads the command too; the category filter narrows to one group.
  await dialog.getByTestId('snip-search').fill('images');
  await expect(dialog.locator('li')).toHaveCount(1);
  await dialog.getByTestId('snip-search').fill('');
  await dialog.getByTestId('snip-filter').selectOption('@none');
  await expect(dialog.locator('li')).toHaveCount(1);
  await expect(dialog.getByTestId('snip-row-disk')).toBeVisible();
  await dialog.getByTestId('snip-filter').selectOption('@all');

  // Edited in place, and deleted.
  await dialog.getByTestId('snip-row-disk').getByTitle('Edit').click();
  await fill(page, 'disk', 'df -h /', 'ops');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.locator('h3')).toHaveText(['docker', 'ops']);
  await dialog.getByTestId('snip-row-ps').getByTitle('Delete').click();
  await expect(dialog.getByTestId('snip-row-ps')).toHaveCount(0);

  // IN THE VAULT, not on the device: the route holds what the screen shows.
  expect(await stored(request)).toEqual([
    { id: expect.any(String), name: 'disk', command: 'df -h /', category: 'ops' },
    { id: expect.any(String), name: 'images', command: 'docker images', category: 'Docker' },
  ]);
  const device = await page.evaluate(() => localStorage.getItem('rite-snippets'));
  expect(device).toBeNull();

  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toBeHidden();
});

test('a library is exported to a file and imported back, without duplicates', async ({
  page,
  request,
}) => {
  await reset(request);
  await request.put('/api/snippets', {
    data: {
      value: JSON.stringify({
        version: 1,
        snippets: [{ id: 's-a', name: 'logs', command: 'journalctl -f', category: 'ops' }],
      }),
    },
  });
  await page.goto('/');
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
  const dialog = await openByChord(page);
  await expect(dialog.getByTestId('snip-row-logs')).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByTestId('snip-export').click(),
  ]);
  expect(download.suggestedFilename()).toBe('rite-snippets.json');
  const exported = JSON.parse(
    await (await download.createReadStream()).toArray().then((c) => Buffer.concat(c).toString()),
  );
  expect(exported).toEqual({
    kind: 'rite-snippets',
    version: 1,
    snippets: [{ name: 'logs', command: 'journalctl -f', category: 'ops' }],
  });

  // Importing the same file adds nothing; a file with one more adds that one.
  const file = (snippets: unknown[]) => ({
    name: 'in.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ kind: 'rite-snippets', version: 1, snippets })),
  });
  await dialog.getByTestId('snip-import-file').setInputFiles(file(exported.snippets));
  await expect(dialog.getByTestId('snip-notice')).toHaveText('0 imported, 1 already there.');
  await dialog
    .getByTestId('snip-import-file')
    .setInputFiles(file([...exported.snippets, { name: 'up', command: 'uptime' }]));
  await expect(dialog.getByTestId('snip-notice')).toHaveText('1 imported, 1 already there.');
  await expect(dialog.getByTestId('snip-row-up')).toBeVisible();

  // A file that is not a snippets file says so and changes nothing.
  await dialog.getByTestId('snip-import-file').setInputFiles({
    name: 'x.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"marks":[]}'),
  });
  await expect(dialog.getByTestId('snip-notice')).toHaveText('Not a snippets file.');
  expect((await stored(request)).map((s) => s.name)).toEqual(['logs', 'up']);
});

test("the device's library from before 0.3.2 moves into an empty vault library, once", async ({
  page,
  request,
}) => {
  await reset(request);
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem(
        'rite-snippets',
        JSON.stringify([{ id: 's-old', name: 'old one', command: 'echo old' }]),
      );
    }
  });
  await page.goto('/');
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
  const dialog = await openByChord(page);
  await expect(dialog.getByTestId('snip-row-old one')).toBeVisible();
  expect(await stored(request)).toEqual([
    { id: expect.any(String), name: 'old one', command: 'echo old' },
  ]);
  // Dropped from the device, so a second vault does not take it again.
  expect(await page.evaluate(() => localStorage.getItem('rite-snippets'))).toBeNull();
});

test("a second device's library merges into one that already holds snippets", async ({
  page,
  request,
}) => {
  await reset(request);
  await request.put('/api/snippets', {
    data: {
      value: JSON.stringify({
        version: 1,
        snippets: [
          { id: 's-a', name: 'disk', command: 'df -h' },
          { id: 's-b', name: 'logs', command: 'journalctl -f' },
        ],
      }),
    },
  });
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem(
        'rite-snippets',
        JSON.stringify([
          // Held already: skipped. Same name, other command: added beside. New: added.
          { id: 's-a', name: 'disk', command: 'df -h' },
          { id: 's-x', name: 'disk', command: 'df -i' },
          { id: 's-b', name: 'up', command: 'uptime' },
        ]),
      );
    }
  });
  await page.goto('/');
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
  const dialog = await openByChord(page);
  await expect(dialog.getByTestId('snip-row-up')).toBeVisible();
  await expect(dialog.getByTestId('snip-row-disk')).toHaveCount(2);

  const kept = await stored(request);
  expect(kept.map((s) => [s.name, s.command])).toEqual([
    ['disk', 'df -h'],
    ['logs', 'journalctl -f'],
    ['disk', 'df -i'],
    ['up', 'uptime'],
  ]);
  expect(new Set(kept.map((s) => (s as { id: string }).id)).size).toBe(4);
  expect(await page.evaluate(() => localStorage.getItem('rite-snippets'))).toBeNull();

  // Once: a reload finds nothing left to merge.
  await page.reload();
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
  await openByChord(page);
  expect(await stored(request)).toHaveLength(4);
});

test('a kept library this build does not read is left as it is, and not editable', async ({
  page,
  request,
}) => {
  const later = JSON.stringify({
    version: 2,
    snippets: [{ id: 's-f', name: 'future', command: 'echo next', tags: ['x'] }],
  });
  await request.put('/api/snippets', { data: { value: later } });
  await page.addInitScript(() => {
    localStorage.setItem(
      'rite-snippets',
      JSON.stringify([{ id: 's-old', name: 'kept', command: 'echo kept' }]),
    );
  });
  await page.goto('/');
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
  const dialog = await openByChord(page);

  await expect(dialog.getByTestId('snip-unavailable')).toContainText('unknown format');
  await expect(dialog.getByTestId('snip-new')).toHaveCount(0);
  await expect(dialog.getByTestId('snip-import')).toHaveCount(0);
  // Untouched, and the device library is not merged into it.
  const text = ((await (await request.get('/api/snippets')).json()) as { text: string }).text;
  expect(text).toBe(later);
  expect(await page.evaluate(() => localStorage.getItem('rite-snippets'))).toContain('kept');
  await reset(request);
});

test('a full library refuses one more, and a failed delete says so', async ({ page, request }) => {
  await reset(request);
  await request.put('/api/snippets', {
    data: {
      value: JSON.stringify({
        version: 1,
        snippets: Array.from({ length: 500 }, (_, i) => ({
          id: `s-${i}`,
          name: `n${i}`,
          command: `echo ${i}`,
        })),
      }),
    },
  });
  await page.goto('/');
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
  const dialog = await openByChord(page);
  await dialog.getByTestId('snip-search').fill('n7');
  await expect(dialog.getByTestId('snip-row-n7')).toBeVisible();

  await dialog.getByTestId('snip-new').click();
  const form = page.getByTestId('snip-form');
  await expect(form.getByLabel('Name')).toHaveAttribute('maxlength', '60');
  await expect(form.getByLabel('Category')).toHaveAttribute('maxlength', '32');
  await expect(form.getByLabel(/Command/)).toHaveAttribute('maxlength', '4000');
  await fill(page, 'one more', 'echo more');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(form).toContainText('Library full: 500 snippets.');
  expect(await stored(request)).toHaveLength(500);

  // A write that fails is said, like any other failure, and the row stays.
  await page.route('**/api/snippets', (route) =>
    route.request().method() === 'GET' ? route.fallback() : route.fulfill({ status: 500 }),
  );
  await dialog.getByTestId('snip-row-n7').getByTitle('Delete').click();
  await expect(dialog.getByTestId('snip-notice')).toContainText('Not saved');
  await expect(dialog.getByTestId('snip-row-n7')).toBeVisible();
  await page.unroute('**/api/snippets');
  await reset(request);
});

test('with no support, the device library stays readable, read-only, and is not moved', async ({
  page,
}) => {
  // What a 0.3.1 server, or a window with no vault, answers: no support here.
  await page.route('**/api/snippets', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: { text: null, path: null } })
      : route.fulfill({ status: 404 }),
  );
  await page.addInitScript(() => {
    localStorage.setItem(
      'rite-snippets',
      JSON.stringify([{ id: 's-old', name: 'kept', command: 'echo kept' }]),
    );
  });
  await page.goto('/');
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
  const dialog = await openByChord(page);

  await expect(dialog.getByTestId('snip-unavailable')).toContainText('read-only');
  await expect(dialog.getByTestId('snip-row-kept')).toBeVisible();
  // Run and export, never edit: nothing here could be saved.
  await expect(dialog.getByTestId('snip-new')).toHaveCount(0);
  await expect(dialog.getByTestId('snip-import')).toHaveCount(0);
  await expect(dialog.getByTestId('snip-row-kept').getByTitle('Edit')).toHaveCount(0);
  await expect(dialog.getByTestId('snip-export')).toBeEnabled();
  // Not moved, so a later client with a vault still finds it.
  expect(await page.evaluate(() => localStorage.getItem('rite-snippets'))).toContain('kept');
});

test('a snippet is a palette row, typed into the focused pane like Run', async ({
  page,
  request,
}) => {
  await request.put('/api/snippets', {
    data: {
      value: JSON.stringify({
        version: 1,
        snippets: [
          { id: 'pal1', name: 'two-lines', command: 'echo RITE_SNIP_ONE\necho RITE_SNIP_TWO' },
        ],
      }),
    },
  });
  await page.goto('/');
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(page.locator('.xterm-screen').first()).toBeVisible({ timeout: 15_000 });
  await page.locator('.xterm-screen').first().click();

  // Only with a query, as machines: an empty palette is the command menu.
  await page.keyboard.press('Control+Shift+Space');
  await expect(page.locator('[data-snippet]')).toHaveCount(0);
  await page.getByTestId('palette-input').fill('snippet two');
  await expect(page.getByTestId('palette-row')).toHaveCount(1);
  await expect(page.getByTestId('palette-row').first()).toHaveAttribute(
    'data-snippet',
    'two-lines',
  );
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('command-palette')).toHaveCount(0);

  // Both lines ran, one after the other, in the focused pane.
  for (const marker of ['RITE_SNIP_ONE', 'RITE_SNIP_TWO']) {
    await expect(page.locator('.xterm-rows').filter({ hasText: marker })).toHaveCount(1, {
      timeout: 15_000,
    });
  }

  // No pane left: nothing to type into, so no snippet row — absent, as Run is from the
  // library. After a run, so the library is known to be loaded.
  await page.locator('.xterm-screen').first().click();
  await page.keyboard.press('Control+Shift+W');
  await expect(page.locator('.xterm-screen')).toHaveCount(0, { timeout: 15_000 });
  await page.keyboard.press('Control+Shift+Space');
  await page.getByTestId('palette-input').fill('snippet');
  await expect(page.getByTestId('palette-input')).toHaveValue('snippet');
  await expect(page.locator('[data-snippet]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await reset(request);
});
