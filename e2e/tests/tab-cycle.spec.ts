import { test, expect, type Page } from '@playwright/test';

/**
 * Ctrl+Tab goes to the next tab in the strip, Ctrl+Shift+Tab to the one before, and both
 * wrap. 0.2.10 walked the tabs most recent first, and its first press went left.
 *
 * Tab 0 is clicked last, so a recent-order switcher would answer 2 where this expects 1.
 */
const tabs = (page: Page) => page.getByTestId('tab');

async function activeIndex(page: Page): Promise<number> {
  return tabs(page).evaluateAll((els) => els.findIndex((el) => el.dataset.active === 'true'));
}

async function newTab(page: Page, count: number) {
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(tabs(page)).toHaveCount(count, { timeout: 15_000 });
}

test('Ctrl+Tab steps right through the strip, Ctrl+Shift+Tab left, both wrapping', async ({
  page,
}) => {
  await page.goto('/');
  await newTab(page, 1);
  await newTab(page, 2);
  await newTab(page, 3);
  await tabs(page).nth(0).click();
  await expect.poll(() => activeIndex(page)).toBe(0);

  await page.keyboard.press('Control+Tab');
  await expect.poll(() => activeIndex(page)).toBe(1);
  await page.keyboard.press('Control+Tab');
  await expect.poll(() => activeIndex(page)).toBe(2);
  // From the last, the first.
  await page.keyboard.press('Control+Tab');
  await expect.poll(() => activeIndex(page)).toBe(0);

  // From the first, the last.
  await page.keyboard.press('Control+Shift+Tab');
  await expect.poll(() => activeIndex(page)).toBe(2);
  await page.keyboard.press('Control+Shift+Tab');
  await expect.poll(() => activeIndex(page)).toBe(1);
});
