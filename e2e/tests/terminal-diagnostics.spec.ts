import { test, expect, type Page } from '@playwright/test';

/**
 * The terminal diagnostic, against a real xterm.
 *
 * `e2e/terminal-diagnostics-check.mjs` tests the verdict against a hand-written terminal
 * and container. That proves the comparison, and it cannot prove the reading: a fake
 * agrees with whatever the module expects to find. It already hid one bug — the cell width
 * was read from an element that, in xterm 6, holds the renderer's glyph cache and not the
 * cell. Only a real xterm says what is really in the DOM.
 *
 * Chromium, not WebKitGTK. The fault this instrument exists for lives in the desktop
 * engine, and this does not reproduce it. What it proves is the plumbing a capture from
 * that engine depends on: the preference turns the chord on, the chord is taken in the
 * capture phase, and the capture holds real buffer rows and real DOM rows.
 */

const PREF = 'rite.terminalDiag';

/**
 * Open a terminal with the preference set (or not), run `echo` to put a known line in it,
 * and return a recorder of every byte posted to the shell from then on.
 */
async function openTerminal(page: Page, diag: boolean, marker: string): Promise<number[][]> {
  await page.addInitScript(
    ([key, on]) => {
      if (on) localStorage.setItem(key as string, '1');
      else localStorage.removeItem(key as string);
    },
    [PREF, diag],
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  const screen = page.locator('.xterm-screen').first();
  await expect(screen).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(1000);
  await screen.click();
  // Assembled by the shell so the echoed command line cannot match what is read back.
  await page.keyboard.type(`echo ${marker.slice(0, 4)}""${marker.slice(4)}`, { delay: 20 });
  await page.keyboard.press('Enter');
  await expect(page.locator('.xterm-rows').first()).toContainText(marker, { timeout: 15_000 });
  const sent: number[][] = [];
  page.on('request', (r) => {
    if (r.url().includes('/input')) sent.push(JSON.parse(r.postData() ?? '{}').data ?? []);
  });
  return sent;
}

/** Press the chord and return what landed on the console, or null within `ms`. */
async function chord(page: Page, ms = 5_000): Promise<string | null> {
  const landed = page
    .waitForEvent('console', {
      predicate: (m) => m.text().startsWith('rite terminal diagnostic'),
      timeout: ms,
    })
    .then((m) => m.text())
    .catch(() => null);
  await page.keyboard.press('Control+Shift+KeyY');
  return landed;
}

test('a capture reads the real buffer and the real DOM', async ({ page }) => {
  const marker = 'RITEDIAGPROBE';
  const sent = await openTerminal(page, true, marker);

  const text = await chord(page);
  expect(text, 'the chord produced no capture').not.toBeNull();
  // Nothing reaches the shell. Not because of the capture phase: xterm 6 maps Ctrl+Shift+
  // letter to no input at all (common/input/Keyboard.ts, the `ev.key && ev.ctrlKey`
  // branch), so a bubble-phase listener passes this too — mutated, it survives. What this
  // pins is the outcome, against a future xterm or handler that would send it.
  await page.waitForTimeout(500);
  expect(sent.flat(), 'the chord must not reach the shell').toEqual([]);

  expect(text).toMatch(/verdict\s+buffer and DOM agree on every row/);
  expect(text).toMatch(/renderer: dom/);
  // The output line, as the buffer holds it: proof that `term.buffer` was read.
  expect(text).toMatch(new RegExp(`^ +\\d+ B \\|${marker}\\|$`, 'm'));

  // The cell is a number, and it is the screen over the columns — what xterm sizes the
  // screen element from. The grid line carries the columns.
  const cols = Number(text!.match(/grid\s+(\d+)x\d+/)![1]);
  const cell = Number(text!.match(/cell=([\d.]+)/)![1]);
  const screenW = await page
    .locator('.xterm-screen')
    .first()
    .evaluate((el) => el.getBoundingClientRect().width);
  expect(cell).toBeGreaterThan(0);
  expect(Math.abs(cell * cols - screenW)).toBeLessThan(0.01);

  // The renderer's own correction, read off the row container it sets it on.
  const spacing = await page
    .locator('.xterm-rows')
    .first()
    .evaluate((el) => (el as HTMLElement).style.letterSpacing);
  expect(spacing, 'the DOM renderer sets a letter-spacing').not.toBe('');
  expect(text).toContain(`letterSpacing=${spacing}`);
});

test('a DOM row that disagrees with the buffer is named as layer 2', async ({ page }) => {
  const marker = 'RITESTALEROW';
  await openTerminal(page, true, marker);

  // Layer 2 made by hand: the buffer is left alone and one row element is rewritten, which
  // is what a renderer that skipped a row would leave. Nothing marks the row dirty, so
  // xterm does not repaint it before the chord reads it.
  const n = await page
    .locator('.xterm-rows')
    .first()
    .evaluate((rows, m) => {
      const i = Array.from(rows.children).findIndex((el) => el.textContent?.trim() === m);
      rows.children[i].textContent = `${m}XX`;
      return i;
    }, marker);
  expect(n, 'the marker row must exist').toBeGreaterThanOrEqual(0);

  const text = await chord(page);
  expect(text, 'the chord produced no capture').not.toBeNull();
  expect(text).toMatch(/verdict\s+LAYER 2: 1 row\(s\)/);
  expect(text).toMatch(new RegExp(`^! +${n} B \\|${marker}\\|$`, 'm'));
  expect(text).toMatch(new RegExp(`^ +D \\|${marker}XX\\|$`, 'm'));
});

test('without the preference the chord captures nothing', async ({ page }) => {
  await openTerminal(page, false, 'RITENODIAG');
  expect(await chord(page, 2_000), 'a capture holds screen contents; off by default').toBeNull();
});
