import { test, expect, type Page } from '@playwright/test';

/**
 * Ctrl+Alt+arrow moves the keyboard to the pane on that side.
 *
 * Measured where it matters: which terminal holds `document.activeElement`, the textarea
 * xterm reads keys from. The focus ring alone would pass on a tree that marked a pane
 * focused while the keys still went to the old one.
 *
 * Layout under test, built with the split chords: `left | (top over bottom)`. From the
 * left pane, Right lands on `top`: both right panes are level with its middle (the split
 * is at 0.5), they share as much edge, and the tie goes to the topmost.
 */
const terms = (page: Page) => page.locator('.xterm');

async function focusedIndex(page: Page): Promise<number> {
  return terms(page).evaluateAll((els) =>
    els.findIndex((el) => el.contains(document.activeElement)),
  );
}

test('Ctrl+Alt+arrows walk a split layout, and stop at its edges', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(terms(page).first()).toBeVisible({ timeout: 15_000 });
  await terms(page).first().click();

  await page.keyboard.press('Control+Shift+H');
  await expect(terms(page)).toHaveCount(2, { timeout: 20_000 });
  // The arrival takes focus: the right pane.
  await expect.poll(() => focusedIndex(page)).toBe(1);
  await page.keyboard.press('Control+Shift+D');
  await expect(terms(page)).toHaveCount(3, { timeout: 20_000 });
  // DOM order: left, top, bottom. The new pane is the bottom one.
  await expect.poll(() => focusedIndex(page)).toBe(2);

  await page.keyboard.press('Control+Alt+ArrowLeft');
  await expect.poll(() => focusedIndex(page)).toBe(0);
  // The left edge: nothing further, focus stays.
  await page.keyboard.press('Control+Alt+ArrowLeft');
  await expect.poll(() => focusedIndex(page)).toBe(0);
  await page.keyboard.press('Control+Alt+ArrowRight');
  await expect.poll(() => focusedIndex(page)).toBe(1);
  await page.keyboard.press('Control+Alt+ArrowDown');
  await expect.poll(() => focusedIndex(page)).toBe(2);
  await page.keyboard.press('Control+Alt+ArrowUp');
  await expect.poll(() => focusedIndex(page)).toBe(1);
  await page.keyboard.press('Control+Alt+ArrowUp');
  await expect.poll(() => focusedIndex(page)).toBe(1);

  // The keys go where the focus went, not only the ring.
  const to: string[] = [];
  page.on('request', (r) => {
    const m = /\/api\/terminal\/([^/]+)\/input$/.exec(r.url());
    if (m) to.push(m[1]);
  });
  await page.keyboard.type('a');
  await page.keyboard.press('Control+Alt+ArrowLeft');
  await expect.poll(() => focusedIndex(page)).toBe(0);
  await page.keyboard.type('b');
  await expect.poll(() => new Set(to).size, { timeout: 5_000 }).toBe(2);
});

test('the palette lists and runs them, and the cheatsheet shows them with arrows', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(terms(page).first()).toBeVisible({ timeout: 15_000 });
  await terms(page).first().click();
  await page.keyboard.press('Control+Shift+H');
  await expect(terms(page)).toHaveCount(2, { timeout: 20_000 });
  await expect.poll(() => focusedIndex(page)).toBe(1);

  await page.keyboard.press('Control+Shift+Space');
  await expect(page.getByTestId('command-palette')).toBeVisible();
  await page.getByTestId('palette-input').fill('focus the pane on the left');
  const row = page.getByTestId('palette-row');
  await expect(row).toHaveCount(1);
  await expect(row.first()).toContainText('Ctrl+Alt+←');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('command-palette')).toHaveCount(0);
  // Run from the palette, the keyboard still lands in the pane: the palette's input
  // gave the focus back, and the terminal took it.
  await expect.poll(() => focusedIndex(page)).toBe(0);

  await page.keyboard.press('Control+Shift+?');
  const sheet = page.getByTestId('shortcuts-cheatsheet');
  await expect(sheet).toBeVisible();
  for (const [label, chord] of [
    ['Focus the pane on the left', 'Ctrl+Alt+←'],
    ['Focus the pane on the right', 'Ctrl+Alt+→'],
    ['Focus the pane above', 'Ctrl+Alt+↑'],
    ['Focus the pane below', 'Ctrl+Alt+↓'],
  ]) {
    await expect(sheet.getByTestId('cheatsheet-row').filter({ hasText: label })).toContainText(
      chord,
    );
  }
});
