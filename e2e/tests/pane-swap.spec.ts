import { test, expect, type Page } from '@playwright/test';

/**
 * Two panes trade places: dropped onto the centre of another pane, or from the palette.
 *
 * The edges of a pane keep doing what they did, cutting it in two. Swapping is measured
 * by what each place shows afterwards — a marker typed into each shell before — and by
 * the server: no session is opened, because the same two sessions just moved.
 */
const terms = (page: Page) => page.locator('.xterm');
const rows = (page: Page) => page.locator('.xterm-rows');
const grips = (page: Page) => page.getByTitle('Drag to reorganize pane');

async function focusedIndex(page: Page): Promise<number> {
  return terms(page).evaluateAll((els) =>
    els.findIndex((el) => el.contains(document.activeElement)),
  );
}

async function say(page: Page, index: number, marker: string) {
  await terms(page).nth(index).click();
  await page.keyboard.type(`echo ${marker}-$((6*7))`);
  await page.keyboard.press('Enter');
  await expect(rows(page).nth(index)).toContainText(`${marker}-42`, { timeout: 20_000 });
}

/** Two panes side by side, LEFT and RIGHT written in them. */
async function twoPanes(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(terms(page).first()).toBeVisible({ timeout: 15_000 });
  await terms(page).first().click();
  await page.keyboard.press('Control+Shift+H');
  await expect(terms(page)).toHaveCount(2, { timeout: 20_000 });
  await say(page, 0, 'LEFT');
  await say(page, 1, 'RIGHT');
}

function countOpens(page: Page) {
  const opened: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/api\/terminal\/(local|ssh)$/.test(r.url()))
      opened.push(r.url());
  });
  return opened;
}

async function centreOf(page: Page, index: number) {
  const box = (await terms(page).nth(index).boundingBox())!;
  return { x: box.width / 2, y: box.height / 2 };
}

test('a pane dropped on the centre of another swaps with it, sessions and all', async ({
  page,
}) => {
  await twoPanes(page);
  const opened = countOpens(page);
  const before = await terms(page).evaluateAll((els) => els.map((el) => el.clientWidth));

  await grips(page)
    .nth(0)
    .dragTo(terms(page).nth(1), { targetPosition: await centreOf(page, 1) });

  await expect(rows(page).nth(0)).toContainText('RIGHT-42');
  await expect(rows(page).nth(1)).toContainText('LEFT-42');
  await expect(terms(page)).toHaveCount(2);
  // The places kept their sizes: only what is in them changed.
  expect(await terms(page).evaluateAll((els) => els.map((el) => el.clientWidth))).toEqual(before);
  expect(opened).toEqual([]);
});

test('an edge still cuts the target pane, as before', async ({ page }) => {
  await twoPanes(page);
  const box = (await terms(page).nth(1).boundingBox())!;
  // Near the bottom edge of the right pane: the left pane lands below it.
  await grips(page)
    .nth(0)
    .dragTo(terms(page).nth(1), { targetPosition: { x: box.width / 2, y: box.height - 8 } });
  await expect(rows(page).nth(0)).toContainText('RIGHT-42');
  await expect(rows(page).nth(1)).toContainText('LEFT-42');
  // Stacked now, not side by side: the same x, one under the other.
  const [top, bottom] = await terms(page).evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect()).map((r) => ({ x: r.x, y: r.y })),
  );
  expect(Math.abs(top.x - bottom.x)).toBeLessThan(2);
  expect(bottom.y).toBeGreaterThan(top.y);
});

test('the palette swaps the focused pane with its neighbour, and the keys follow it', async ({
  page,
}) => {
  await twoPanes(page);
  const opened = countOpens(page);
  await terms(page).nth(0).click();
  await expect.poll(() => focusedIndex(page)).toBe(0);

  await page.keyboard.press('Control+Shift+Space');
  await page.getByTestId('palette-input').fill('swap with the pane on the right');
  await expect(page.getByTestId('palette-row')).toHaveCount(1);
  await page.keyboard.press('Enter');

  await expect(rows(page).nth(0)).toContainText('RIGHT-42');
  await expect(rows(page).nth(1)).toContainText('LEFT-42');
  // The focused pane moved right, and the keyboard went with it.
  await expect.poll(() => focusedIndex(page)).toBe(1);
  expect(opened).toEqual([]);

  // And back, from the right.
  await page.keyboard.press('Control+Shift+Space');
  await page.getByTestId('palette-input').fill('swap with the pane on the left');
  await page.keyboard.press('Enter');
  await expect(rows(page).nth(0)).toContainText('LEFT-42');
  await expect(rows(page).nth(1)).toContainText('RIGHT-42');
  await expect.poll(() => focusedIndex(page)).toBe(0);
});
