import { test, expect } from '@playwright/test';
import { openSettings } from './support/headerBar';
import { createMachine, ensureCollection } from './support/localVault';

/**
 * The command palette: everything runnable, found by typing.
 *
 * The ranking is a pure function and lives in `e2e/palette-filter-check.mjs`, where ties
 * and regex-shaped queries can be asserted in milliseconds. What only a real window can
 * show is the part this file holds: that the chord opens it, that what it lists is what
 * can actually run RIGHT NOW, and that Enter runs it.
 *
 * Availability is the claim worth proving. The registry holds a handler only while a
 * mounted component implements the command with `enabled` true, so a pane command with no
 * pane open is ABSENT rather than greyed out — a disabled row says "not now" without
 * saying why or what instead.
 */

async function openPalette(page: import('@playwright/test').Page) {
  await page.keyboard.press('Control+Shift+Space');
  await expect(page.getByTestId('command-palette')).toBeVisible();
}

const rows = (page: import('@playwright/test').Page) => page.getByTestId('palette-row');

/**
 * Open a LOCAL terminal pane.
 *
 * Not an SSH machine, deliberately. A first SSH connection meets an unknown host key and
 * strict mode refuses it, so a spec that connects depends on some earlier spec having
 * trusted the harness — which is a test that passes on run order. A local shell needs no
 * host key and no network, and a pane is a pane as far as the registry is concerned.
 */
async function openLocalPane(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(page.locator('.xterm-screen').first()).toBeVisible({ timeout: 15_000 });
  await page.locator('.xterm-screen').first().click();
}

test('the palette opens on its chord and lists only what can run', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });

  await openPalette(page);
  // With no pane open, the pane commands have nobody implementing them, so they are not
  // there to be run. This is the assertion the whole registry exists for.
  await expect(rows(page).filter({ hasText: 'Close pane' })).toHaveCount(0);
  await expect(rows(page).filter({ hasText: 'Search in pane' })).toHaveCount(0);
  // What IS implemented by an always-mounted component is listed.
  await expect(rows(page).filter({ hasText: 'Open settings' })).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('command-palette')).toHaveCount(0);
});

test('a command appears once something is implementing it', async ({ page }) => {
  await page.goto('/');
  await openLocalPane(page);

  await openPalette(page);
  // The same command that was absent a moment ago, now that a pane is focused. Absence
  // and presence are the same mechanism seen twice, which is why both are asserted.
  await expect(rows(page).filter({ hasText: 'Close pane' })).toHaveCount(1);
  await expect(rows(page).filter({ hasText: 'Search in pane' })).toHaveCount(1);

  // The chord shows beside the command, read from the same store the keyboard dispatches
  // from — so a remap moves it here and a changed default cannot leave a stale chord in a
  // second list. This app has made that mistake before.
  const close = rows(page).filter({ hasText: 'Close pane' });
  await expect(close.locator('kbd')).toHaveText('Ctrl+Shift+W');

  await page.keyboard.press('Escape');
});

test('typing filters, and Enter runs what is picked', async ({ page }) => {
  await page.goto('/');
  // One pane to start from, so the split that follows is visible as a change and not as
  // a count that happened to be right.
  const panes = page.locator('.xterm-screen');
  const before = await panes.count();
  await openLocalPane(page);
  await expect(panes).toHaveCount(before + 1);

  await openPalette(page);
  await page.getByTestId('palette-input').fill('split horizontally');
  await expect(rows(page)).toHaveCount(1);
  // The first row is pre-selected, because the chord exists to run something.
  await expect(rows(page).first()).toHaveAttribute('data-picked', 'true');

  await page.keyboard.press('Enter');
  // It closed, and the command it named actually ran — a palette that lists without
  // running is a cheatsheet.
  await expect(page.getByTestId('command-palette')).toHaveCount(0);
  await expect(panes).toHaveCount(before + 2, { timeout: 20_000 });
});

test('a query nothing matches says so, and Enter does nothing', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });

  await openPalette(page);
  await page.getByTestId('palette-input').fill('zzzz-no-such-command');
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByTestId('palette-empty')).toBeVisible();

  // Enter on nothing must not close and must not run: a palette that falls back to the
  // first command when nothing matches would run something nobody asked for.
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('command-palette')).toBeVisible();

  await page.keyboard.press('Escape');
});

test('a command with no chord is still listed, and still assignable one', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });

  // `settings.open` ships without a chord on purpose: only a handful of chords can be
  // good, and the palette finds the rest. So its row carries no kbd at all — an empty box
  // beside a row reads as a chord nobody can see.
  await openPalette(page);
  const settingsRow = rows(page).filter({ hasText: 'Open settings' });
  await expect(settingsRow).toHaveCount(1);
  await expect(settingsRow.locator('kbd')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // And the Settings screen still offers it a chord. It used to skip any command without
  // a binding, which was quietly refusing to assign one to exactly the commands that need
  // it most.
  await openSettings(page);
  await page.getByTestId('settings-nav-keyboard').click();
  await expect(page.getByTestId('shortcut-row-settings.open')).toBeVisible();
  await expect(page.getByTestId('shortcut-binding-settings.open')).toHaveText('Unassigned');
});

test('a saved machine is found by name, and Enter connects to it', async ({ page, request }) => {
  // The harness's key is not what this is about: trusted on first sight, like hit-test.
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  const name = `palette-${Date.now()}`;
  await createMachine(request, await ensureCollection(request, 'Palette'), { name });

  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });

  // Without a query the palette is the command menu it was: no machine in it.
  await openPalette(page);
  await expect(page.locator(`[data-machine="${name}"]`)).toHaveCount(0);

  await page.getByTestId('palette-input').fill(name);
  await expect(rows(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(rows(page).first()).toHaveAttribute('data-machine', name);
  // The address is searched too, and shown.
  await expect(rows(page).first()).toContainText('riteuser@127.0.0.1');

  await page.keyboard.press('Enter');
  await expect(page.getByTestId('command-palette')).toHaveCount(0);
  await expect(page.locator('.xterm-screen').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[aria-label="Open tabs"]')).toContainText(name);
});

/**
 * Layouts in the palette, and the arrangement saved as one.
 *
 * The layouts document is server-side state shared by the suite, so each test starts it
 * from a known value and empties it at the end.
 */
const LAYOUT_DOC =
  '[[layout]]\nname = "pal-layout"\n\n' +
  '  [[layout.pane]]\n  command = "echo RITE_PAL_ONE"\n\n' +
  '  [[layout.pane]]\n  command = "echo RITE_PAL_TWO"\n  split = "down"\n';

test('a layout is a palette row, and picking it opens the layout', async ({ page, request }) => {
  await request.put('/api/layouts', { data: { value: LAYOUT_DOC } });
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  const panes = page.locator('.xterm-screen');

  // Not on an empty query, where the palette is the command menu.
  await openPalette(page);
  await expect(page.locator('[data-layout]')).toHaveCount(0);
  await page.getByTestId('palette-input').fill('pal-layout');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toHaveAttribute('data-layout', 'pal-layout');
  await expect(rows(page).first()).toContainText('Layout: pal-layout');
  await page.keyboard.press('Enter');

  // Its own tab, its two panes, their commands run: what the Layouts menu opens.
  await expect(panes).toHaveCount(2, { timeout: 30_000 });
  for (const marker of ['RITE_PAL_ONE', 'RITE_PAL_TWO']) {
    await expect(page.locator('.xterm-rows').filter({ hasText: marker })).toHaveCount(1, {
      timeout: 15_000,
    });
  }
  await expect(page.locator('[aria-label="Open tabs"]')).toContainText('pal-layout');

  // The launcher: the palette narrowed to the layouts, all of them with no query.
  await openPalette(page);
  await page.getByTestId('palette-input').fill('launch a layout');
  await expect(rows(page).first()).toHaveAttribute('data-command', 'layouts.launch');
  await expect(rows(page).first().locator('kbd')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('command-palette')).toBeVisible();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toHaveAttribute('data-layout', 'pal-layout');
  await page.keyboard.press('Escape');

  await request.put('/api/layouts', { data: { value: '' } });
});

/**
 * Each visible pane's box, as shares of the area they fill together, in reading order.
 *
 * The box of the split's cell that holds the terminal, not the terminal's own: xterm sizes
 * its screen in whole character cells, and a pane's header or note takes rows from it.
 */
async function arrangement(page: import('@playwright/test').Page) {
  const boxes = await page.locator('.xterm-screen:visible').evaluateAll((els) =>
    els.map((el) => {
      let cell: Element = el;
      while (
        cell.parentElement &&
        !cell.parentElement.querySelector(':scope > [data-testid^="split-divider"]')
      )
        cell = cell.parentElement;
      return cell.getBoundingClientRect().toJSON();
    }),
  );
  const left = Math.min(...boxes.map((b) => b.left));
  const top = Math.min(...boxes.map((b) => b.top));
  const width = Math.max(...boxes.map((b) => b.right)) - left;
  const height = Math.max(...boxes.map((b) => b.bottom)) - top;
  // Rounded to a twentieth: the file keeps whole percentages, and borders cost pixels.
  const r = (v: number) => Math.round(v * 20) / 20;
  return boxes
    .map((b) => [r((b.left - left) / width), r((b.top - top) / height), r(b.width / width)])
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

/** Drag a divider to `share` of the panes' extent along `axis`. */
async function drag(
  page: import('@playwright/test').Page,
  divider: string,
  share: number,
  axis: 'x' | 'y',
) {
  const handle = (await page.locator(divider).first().boundingBox())!;
  const boxes = await page
    .locator('.xterm-screen:visible')
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
  const from = Math.min(...boxes.map((b) => (axis === 'x' ? b.left : b.top)));
  const to = Math.max(...boxes.map((b) => (axis === 'x' ? b.right : b.bottom)));
  const cx = handle.x + handle.width / 2;
  const cy = handle.y + handle.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const target = from + (to - from) * share;
  await page.mouse.move(axis === 'x' ? target : cx, axis === 'y' ? target : cy, { steps: 5 });
  await page.mouse.up();
}

test('the arrangement saved as a layout relaunches the same', async ({ page, request }) => {
  // One layout already there, so the Layouts menu is on screen to save from.
  await request.put('/api/layouts', { data: { value: LAYOUT_DOC } });
  await page.goto('/');
  await openLocalPane(page);
  const panes = page.locator('.xterm-screen:visible');

  // Three panes: one, then cut right, then the left one cut down.
  await openPalette(page);
  await page.getByTestId('palette-input').fill('split horizontally');
  await page.keyboard.press('Enter');
  await expect(panes).toHaveCount(2, { timeout: 20_000 });
  await panes.first().click();
  await openPalette(page);
  await page.getByTestId('palette-input').fill('split vertically');
  await page.keyboard.press('Enter');
  await expect(panes).toHaveCount(3, { timeout: 20_000 });
  // Off the half, both ways: a share written the wrong way round reads the same at 50 %.
  await drag(page, '[data-testid="split-divider-horizontal"]:visible', 0.3, 'x');
  await drag(page, '[data-testid="split-divider-vertical"]:visible', 0.7, 'y');
  const before = await arrangement(page);
  expect(before.map((b) => b[2])).toContain(0.3);

  // The palette offers it; the Layouts menu does too, and that is the way taken here.
  await openPalette(page);
  await page.getByTestId('palette-input').fill('save the arrangement');
  await expect(rows(page).first()).toHaveAttribute('data-command', 'layouts.saveCurrent');
  await page.keyboard.press('Escape');
  await page.getByTestId('layouts-button').first().click();
  await page.getByTestId('save-layout-from-menu').click();
  const dialog = page.getByTestId('save-layout');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('save-layout-name').fill('pal-saved');
  await dialog.getByTestId('save-layout-submit').click();
  await expect(dialog).toHaveCount(0);

  // Written into the same document, after what was there, with every cut spelled out.
  const text = ((await (await request.get('/api/layouts')).json()) as { text: string }).text;
  expect(text.startsWith(LAYOUT_DOC.trimEnd())).toBeTruthy();
  expect(text).toContain('name = "pal-saved"');
  expect(text).toContain('split = "right"');
  expect(text).toContain('split = "down"');
  expect(text).toContain('of = ');

  // And it relaunches into the same arrangement, in a tab of its own.
  await openPalette(page);
  await page.getByTestId('palette-input').fill('pal-saved');
  await expect(rows(page)).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(page.locator('[aria-label="Open tabs"]')).toContainText('pal-saved');
  await expect(panes).toHaveCount(3, { timeout: 30_000 });
  expect(await arrangement(page)).toEqual(before);

  await request.put('/api/layouts', { data: { value: '' } });
});
