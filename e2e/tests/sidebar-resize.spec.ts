import { test, expect, type Page } from '@playwright/test';

/**
 * The sidebar is resized from its right edge, keeps its width on this device, and offers
 * the handle only once it is fully open: while it slides, its width is an animation frame
 * and a drag started there would jump.
 */

const width = async (page: Page) =>
  Math.round((await page.getByTestId('sidebar').boundingBox())!.width);

test('the sidebar is resized from its edge, only once fully open, and keeps its width', async ({
  page,
}) => {
  await page.goto('/');
  const handle = page.getByTestId('sidebar-resize');
  await expect(handle).toBeVisible({ timeout: 15_000 });
  expect(await width(page)).toBe(290);

  // Drag 120 px to the right.
  const box = (await handle.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, y, { steps: 5 });
  await page.mouse.move(box.x + box.width / 2 + 120, y, { steps: 5 });
  await page.mouse.up();
  expect(await width(page)).toBe(410);

  // Kept across a reload; bounded at 640.
  await page.reload();
  await expect(handle).toBeVisible({ timeout: 15_000 });
  expect(await width(page)).toBe(410);
  const b2 = (await handle.boundingBox())!;
  await page.mouse.move(b2.x + 2, b2.y + 100);
  await page.mouse.down();
  await page.mouse.move(b2.x + 900, b2.y + 100, { steps: 5 });
  await page.mouse.up();
  expect(await width(page)).toBe(640);

  // Double-click: back to the default.
  await handle.dblclick();
  // Animated back, so read it once the slide is over.
  await expect.poll(() => width(page)).toBe(290);

  // Hidden, then shown again: no handle while it slides in, then the handle.
  await page.getByTitle('Hide sidebar').first().click();
  await expect(handle).toHaveCount(0);
  // Closed, only its 1 px border is left.
  await expect.poll(() => width(page)).toBeLessThanOrEqual(1);
  await page.mouse.move(2, 300);
  await page.getByTestId('sidebar-reveal').click();
  await expect(handle).toHaveCount(0);
  await expect(handle).toBeVisible();
  expect(await width(page)).toBe(290);
});
