import { test, expect, type Page } from '@playwright/test';

/**
 * Ctrl+Tab goes back to the tab used before this one, not to the next one in the strip.
 *
 * Three tabs, used in the order 0, 1, 2, then 0. A strip-order switcher and a recent-order
 * one disagree on every step below, so each assertion tells them apart.
 */
const tabs = (page: Page) => page.getByTestId('tab');

async function activeIndex(page: Page): Promise<number> {
  return tabs(page).evaluateAll((els) => els.findIndex((el) => el.dataset.active === 'true'));
}

async function newTab(page: Page, count: number) {
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(tabs(page)).toHaveCount(count, { timeout: 15_000 });
}

test('Ctrl+Tab walks the tabs most recent first, and letting go settles it', async ({ page }) => {
  await page.goto('/');
  await newTab(page, 1);
  await newTab(page, 2);
  await newTab(page, 3);
  await expect.poll(() => activeIndex(page)).toBe(2);
  // Used last: 0, then 2 before it, then 1.
  await tabs(page).nth(0).click();
  await expect.poll(() => activeIndex(page)).toBe(0);

  // One press and let go: the tab used before, which is 2 — the strip's next would be 1.
  await page.keyboard.press('Control+Tab');
  await expect.poll(() => activeIndex(page)).toBe(2);

  // Again: back to 0, because letting go put 2 first.
  await page.keyboard.press('Control+Tab');
  await expect.poll(() => activeIndex(page)).toBe(0);

  // Held through two presses: 2, then 1 — the order stays frozen while the key is down.
  await page.keyboard.down('Control');
  await page.keyboard.press('Tab');
  await expect.poll(() => activeIndex(page)).toBe(2);
  await page.keyboard.press('Tab');
  await expect.poll(() => activeIndex(page)).toBe(1);
  await page.keyboard.up('Control');

  // Settled on 1, so the tab before it is now 0.
  await page.keyboard.press('Control+Tab');
  await expect.poll(() => activeIndex(page)).toBe(0);

  // And Shift goes the other way: from 0 the far end of 0, 1, 2 is 2.
  await page.keyboard.press('Control+Shift+Tab');
  await expect.poll(() => activeIndex(page)).toBe(2);
});
