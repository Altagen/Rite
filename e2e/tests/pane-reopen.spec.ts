import { test, expect, type Page } from '@playwright/test';
import { createMachine, ensureCollection } from './support/localVault';

/**
 * Reopening what was just closed: the last pane, back where it was, or the last tab.
 *
 * What comes back is a NEW session on the same target, and the tests hold both halves:
 * the place (positions to the pixel), and the session (a connect request went out, and
 * the old screen's marker is not on the new one).
 *
 * Ctrl+Shift+T is the desktop's chord. A browser keeps it for its own tabs, so the web
 * build ships the command without one; the palette runs it in both.
 */
const terms = (page: Page) => page.locator('.xterm');
const rows = (page: Page) => page.locator('.xterm-rows');
const tabs = (page: Page) => page.getByTestId('tab');

/** The token the desktop shell injects, so the tree renders as a native window. */
async function asDesktop(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { __RITE_TOKEN__?: string }).__RITE_TOKEN__ = 'e2e-native';
  });
}

async function focusedIndex(page: Page): Promise<number> {
  return terms(page).evaluateAll((els) =>
    els.findIndex((el) => el.contains(document.activeElement)),
  );
}

async function boxes(page: Page) {
  return terms(page).evaluateAll((els) =>
    els
      .map((el) => el.getBoundingClientRect())
      .map((r) => [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]),
  );
}

function countOpens(page: Page) {
  const opened: string[] = [];
  page.on('request', (r) => {
    const m = /\/api\/terminal\/(local|ssh)$/.exec(r.url());
    if (r.method() === 'POST' && m) opened.push(m[1]);
  });
  return opened;
}

async function say(page: Page, index: number, marker: string) {
  await terms(page).nth(index).click();
  await page.keyboard.type(`echo ${marker}-$((6*7))`);
  await page.keyboard.press('Enter');
  await expect(rows(page).nth(index)).toContainText(`${marker}-42`, { timeout: 20_000 });
}

/** `left | (top over bottom)`, the top pane's split made at an uneven share. */
async function threePanes(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(terms(page).first()).toBeVisible({ timeout: 15_000 });
  await terms(page).first().click();
  await page.keyboard.press('Control+Shift+H');
  await expect(terms(page)).toHaveCount(2, { timeout: 20_000 });
  await page.keyboard.press('Control+Shift+D');
  await expect(terms(page)).toHaveCount(3, { timeout: 20_000 });
}

test('desktop: Ctrl+Shift+T puts a closed pane back where it was, as a new shell', async ({
  page,
}) => {
  await asDesktop(page);
  await threePanes(page);
  await say(page, 1, 'TOP');
  const before = await boxes(page);
  const opened = countOpens(page);

  // The top-right pane: its neighbour (the bottom one) takes its place.
  await terms(page).nth(1).click();
  await page.keyboard.press('Control+Shift+W');
  await expect(terms(page)).toHaveCount(2);

  await page.keyboard.press('Control+Shift+T');
  await expect(terms(page)).toHaveCount(3, { timeout: 20_000 });
  // The same place, to the pixel, and the keyboard in it.
  await expect.poll(() => boxes(page)).toEqual(before);
  await expect.poll(() => focusedIndex(page)).toBe(1);
  // A new shell: one local session opened, and the old screen is not there.
  expect(opened).toEqual(['local']);
  await say(page, 1, 'AGAIN');
  await expect(rows(page).nth(1)).not.toContainText('TOP-42');
});

test('desktop: closes come back newest first, and a pane whose tab is gone gets a tab', async ({
  page,
}) => {
  await asDesktop(page);
  await threePanes(page);
  const before = await boxes(page);

  // Left first, then bottom: the bottom comes back first, then the left.
  await terms(page).nth(0).click();
  await page.keyboard.press('Control+Shift+W');
  await expect(terms(page)).toHaveCount(2);
  await terms(page).nth(1).click();
  await page.keyboard.press('Control+Shift+W');
  await expect(terms(page)).toHaveCount(1);

  await page.keyboard.press('Control+Shift+T');
  await expect(terms(page)).toHaveCount(2, { timeout: 20_000 });
  await page.keyboard.press('Control+Shift+T');
  await expect(terms(page)).toHaveCount(3, { timeout: 20_000 });
  await expect.poll(() => boxes(page)).toEqual(before);

  // Every pane closed, so the tab went with them; renamed first, to see the name return.
  await page.getByTestId('tab-select').first().dblclick();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('reopened-name');
  await page.keyboard.press('Enter');
  for (const left of [2, 1, 0]) {
    await terms(page).first().click();
    await page.keyboard.press('Control+Shift+W');
    await expect(terms(page)).toHaveCount(left);
  }
  await expect(tabs(page)).toHaveCount(0);
  await page.keyboard.press('Control+Shift+T');
  await expect(tabs(page)).toHaveCount(1, { timeout: 20_000 });
  await expect(tabs(page).first()).toContainText('reopened-name');
  await expect(terms(page)).toHaveCount(1);
});

test('a closed tab comes back with its arrangement, from the palette, with no chord in a browser', async ({
  page,
}) => {
  await threePanes(page);
  const before = await boxes(page);
  // A second tab, so closing the first leaves the strip and the palette chord reachable.
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(tabs(page)).toHaveCount(2, { timeout: 15_000 });
  await page.getByTestId('tab-select').first().click();
  await expect(terms(page)).toHaveCount(3);

  // A browser keeps Ctrl+Shift+T: nothing in the app answers it, so nothing reopens.
  await tabs(page).first().hover();
  await tabs(page).first().getByTitle('Close tab (3 terminals)').click();
  await page.getByRole('button', { name: 'Close All' }).click();
  await expect(tabs(page)).toHaveCount(1);
  await terms(page).first().click();
  await page.keyboard.press('Control+Shift+T');
  await expect(tabs(page)).toHaveCount(1);

  const opened = countOpens(page);
  await page.keyboard.press('Control+Shift+Space');
  await page.getByTestId('palette-input').fill('reopen closed');
  const row = page.getByTestId('palette-row');
  await expect(row).toHaveCount(1);
  await expect(row.first().locator('kbd')).toHaveCount(0);
  await page.keyboard.press('Enter');

  await expect(tabs(page)).toHaveCount(2, { timeout: 20_000 });
  await expect(terms(page)).toHaveCount(3, { timeout: 20_000 });
  await expect.poll(() => boxes(page)).toEqual(before);
  expect(opened).toEqual(['local', 'local', 'local']);

  // Nothing left to reopen: the palette no longer offers it.
  await page.keyboard.press('Control+Shift+Space');
  await page.getByTestId('palette-input').fill('reopen closed');
  await expect(page.getByTestId('palette-row')).toHaveCount(0);
});

test('desktop: an SSH pane reopens on the same machine, reconnected', async ({ page, request }) => {
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  await request.put('/api/settings/double_click_connect', { data: { value: 'true' } });
  const collectionId = await ensureCollection(request, 'e2e-reopen');
  const name = `e2e-reopen-${Date.now()}`;
  await createMachine(request, collectionId, { name });

  await asDesktop(page);
  await page.goto('/');
  await page.getByText(name).dblclick();
  await expect(terms(page)).toHaveCount(1, { timeout: 20_000 });
  await terms(page).first().click();
  await page.keyboard.type('echo ON-$(whoami)');
  await page.keyboard.press('Enter');
  await expect(rows(page).first()).toContainText('ON-riteuser', { timeout: 20_000 });

  const opened = countOpens(page);
  await page.keyboard.press('Control+Shift+W');
  await expect(tabs(page)).toHaveCount(0);
  await page.keyboard.press('Control+Shift+T');
  await expect(tabs(page)).toHaveCount(1, { timeout: 20_000 });
  await expect(tabs(page).first()).toContainText(name);
  await terms(page).first().click();
  await page.keyboard.type('echo BACK-$(whoami)');
  await page.keyboard.press('Enter');
  await expect(rows(page).first()).toContainText('BACK-riteuser', { timeout: 20_000 });
  await expect(rows(page).first()).not.toContainText('ON-riteuser');
  expect(opened).toEqual(['ssh']);
});
