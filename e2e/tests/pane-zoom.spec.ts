import { test, expect, type Page } from '@playwright/test';

/**
 * Zoom: one pane fills its tab, and the same chord puts the layout back as it was.
 *
 * "As it was" is measured, not assumed: the other panes' sessions are the same sessions
 * (no `/api/terminal/local` call while zooming), their screens still hold what was typed
 * before, and the pane widths come back to the pixel.
 *
 * Layout under test, built with the split chords: `left | (top over bottom)`.
 */
const terms = (page: Page) => page.locator('.xterm');
const rows = (page: Page) => page.locator('.xterm-rows');

async function focusedIndex(page: Page): Promise<number> {
  return terms(page).evaluateAll((els) =>
    els.findIndex((el) => el.contains(document.activeElement)),
  );
}

async function widths(page: Page): Promise<number[]> {
  return terms(page).evaluateAll((els) => els.map((el) => Math.round(el.clientWidth)));
}

/** Three panes, the keyboard in the bottom-right one, and a marker in the left one. */
async function threePanes(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(terms(page).first()).toBeVisible({ timeout: 15_000 });
  await terms(page).first().click();
  await page.keyboard.type('echo LEFT-$((6*7))');
  await page.keyboard.press('Enter');
  await expect(rows(page).first()).toContainText('LEFT-42', { timeout: 20_000 });
  await page.keyboard.press('Control+Shift+H');
  await expect(terms(page)).toHaveCount(2, { timeout: 20_000 });
  await page.keyboard.press('Control+Shift+D');
  await expect(terms(page)).toHaveCount(3, { timeout: 20_000 });
  await expect.poll(() => focusedIndex(page)).toBe(2);
}

/** Count the sessions the client asks the server to open from here on. */
function countOpens(page: Page) {
  const opened: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/api\/terminal\/(local|ssh)$/.test(r.url()))
      opened.push(r.url());
  });
  return opened;
}

test('the chord shows the focused pane alone and the same chord restores the layout', async ({
  page,
}) => {
  await threePanes(page);
  const before = await widths(page);
  const opened = countOpens(page);

  await page.keyboard.press('Control+Shift+Enter');
  await expect(terms(page)).toHaveCount(1);
  // Indicated twice: on the tab, and on the pane's own button.
  await expect(page.getByTestId('tab-zoomed')).toBeVisible();
  await expect(page.getByTestId('pane-zoom')).toHaveAttribute('aria-pressed', 'true');
  // It fills the tab: wider than any of the three were.
  const [alone] = await widths(page);
  expect(alone).toBeGreaterThan(Math.max(...before));
  // And the keys still go to it.
  await expect.poll(() => focusedIndex(page)).toBe(0);

  await page.keyboard.press('Control+Shift+Enter');
  await expect(terms(page)).toHaveCount(3);
  await expect(page.getByTestId('tab-zoomed')).toHaveCount(0);
  await expect.poll(() => widths(page)).toEqual(before);
  // The same sessions: nothing was opened, and the left pane kept its screen.
  await expect(rows(page).first()).toContainText('LEFT-42');
  expect(opened).toEqual([]);
  await expect.poll(() => focusedIndex(page)).toBe(2);
});

test('the pane button, the palette and the tab badge zoom and restore', async ({ page }) => {
  await threePanes(page);

  // The left pane's own button zooms that pane, not the focused one.
  await page.getByTestId('pane-zoom').first().click();
  await expect(terms(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText('LEFT-42');
  // The tab's badge puts the layout back.
  await page.getByTestId('tab-zoomed').click();
  await expect(terms(page)).toHaveCount(3);

  await terms(page).nth(1).click();
  await page.keyboard.press('Control+Shift+Space');
  await page.getByTestId('palette-input').fill('zoom pane');
  const row = page.getByTestId('palette-row');
  await expect(row).toHaveCount(1);
  await expect(row.first()).toContainText('Ctrl+Shift+Enter');
  await page.keyboard.press('Enter');
  await expect(terms(page)).toHaveCount(1);
  await expect(page.getByTestId('pane-zoom')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('pane-zoom').click();
  await expect(terms(page)).toHaveCount(3);
});

test('while zoomed: a focus move, a split and a close each bring the layout back', async ({
  page,
}) => {
  await threePanes(page);

  // A focus move goes to a hidden pane, so the layout comes back with the keys there.
  await page.keyboard.press('Control+Shift+Enter');
  await expect(terms(page)).toHaveCount(1);
  await page.keyboard.press('Control+Alt+ArrowLeft');
  await expect(terms(page)).toHaveCount(3);
  await expect.poll(() => focusedIndex(page)).toBe(0);

  // A split lands in the layout, which is shown.
  await page.keyboard.press('Control+Shift+Enter');
  await expect(terms(page)).toHaveCount(1);
  await page.keyboard.press('Control+Shift+D');
  await expect(terms(page)).toHaveCount(4, { timeout: 20_000 });
  await expect(page.getByTestId('tab-zoomed')).toHaveCount(0);

  // Closing the zoomed pane leaves the others, in their layout.
  await page.keyboard.press('Control+Shift+Enter');
  await expect(terms(page)).toHaveCount(1);
  await page.keyboard.press('Control+Shift+W');
  await expect(terms(page)).toHaveCount(3);
  await expect(page.getByTestId('tab-zoomed')).toHaveCount(0);
  await expect(rows(page).first()).toContainText('LEFT-42');
});

test('a zoom belongs to its tab and survives switching away and back', async ({ page }) => {
  await threePanes(page);
  await page.keyboard.press('Control+Shift+Enter');
  await expect(terms(page)).toHaveCount(1);

  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(page.getByTestId('tab')).toHaveCount(2, { timeout: 15_000 });
  await expect(page.getByTestId('tab-zoomed')).toHaveCount(1);
  await page.getByTestId('tab-select').first().click();
  await expect(terms(page)).toHaveCount(1);
  await expect(page.getByTestId('pane-zoom')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => focusedIndex(page)).toBe(0);

  // A pane alone in its tab has nothing to hide, so it offers no zoom.
  await page.getByTestId('tab-select').nth(1).click();
  await expect(terms(page)).toHaveCount(1);
  await expect(page.getByTestId('pane-zoom')).toHaveCount(0);
});
