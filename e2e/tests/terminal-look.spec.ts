import { test, expect, type Page } from '@playwright/test';
import { openSettings } from './support/headerBar';

/**
 * The terminal's look and its paste guard, set in Settings and kept in the workspace
 * document's `[terminal]` table (ADR 0023). The parser's half — what each key accepts and
 * refuses — is `e2e/layout-file-check.mjs`; the decision of when a paste is asked about is
 * `e2e/clipboard-decision-check.mjs`. What only a window shows is here.
 */

const documentText = async (page: Page) =>
  ((await (await page.request.get('/api/layouts')).json()).text ?? '') as string;

async function openTerminal(page: Page) {
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(page.locator('.xterm-screen').first()).toBeVisible({ timeout: 15_000 });
  await page.locator('.xterm-screen').first().click();
}

const fontSizeOfRows = (page: Page) =>
  page
    .locator('.xterm-rows')
    .first()
    .evaluate((el) => getComputedStyle(el).fontSize);

test('the font size and the cursor are chosen in Settings and written to the document', async ({
  page,
  request,
}) => {
  await request.put('/api/layouts', { data: { value: '' } });
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openTerminal(page);
  await expect.poll(() => fontSizeOfRows(page)).toBe('14px');

  await openSettings(page);
  await page.getByTestId('settings-nav-appearance').click();
  await expect(page.getByTestId('font-size')).toHaveText('14 px');

  await page.getByTestId('font-size').click();
  await page.getByTestId('font-size-18').click();
  await expect.poll(() => documentText(page)).toMatch(/fontSize\s*=\s*"18"/);
  // The pane already open takes it, not only the next one.
  await expect.poll(() => fontSizeOfRows(page)).toBe('18px');

  await page.getByTestId('cursor-style').click();
  await page.getByTestId('cursor-style-bar').click();
  await expect.poll(() => documentText(page)).toMatch(/cursorStyle\s*=\s*"bar"/);
  await page.getByTestId('cursor-blink').click();
  await expect.poll(() => documentText(page)).toMatch(/cursorBlink\s*=\s*false/);

  // Back to the defaults ⇒ the keys go, rather than pinning today's values.
  await page.getByTestId('font-size').click();
  await page.getByTestId('font-size-14').click();
  await page.getByTestId('cursor-style').click();
  await page.getByTestId('cursor-style-block').click();
  await page.getByTestId('cursor-blink').click();
  await expect.poll(() => documentText(page)).not.toMatch(/fontSize|cursorStyle|cursorBlink/);
  await expect.poll(() => fontSizeOfRows(page)).toBe('14px');

  await request.put('/api/layouts', { data: { value: '' } });
});

test('a font list typed in Settings goes to the document and to the open pane', async ({
  page,
  request,
}) => {
  await request.put('/api/layouts', { data: { value: '' } });
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openTerminal(page);
  const family = () =>
    page
      .locator('.xterm-rows')
      .first()
      .evaluate((el) => getComputedStyle(el).fontFamily);
  await expect.poll(family).toContain('JetBrains Mono');

  await openSettings(page);
  await page.getByTestId('settings-nav-appearance').click();
  const field = page.getByTestId('font-family');

  // Refused on screen and never written: the field would otherwise be writing the refusal.
  await field.fill('Hack; color: red');
  await expect(page.getByTestId('font-family-refused')).toBeVisible();
  await field.blur();
  await expect.poll(() => documentText(page)).not.toMatch(/fontFamily/);

  await field.fill('Hack');
  await field.blur();
  await expect.poll(() => documentText(page)).toMatch(/fontFamily\s*=\s*"Hack"/);
  // Tried first, the shipped fonts behind it.
  await expect.poll(family).toMatch(/^"?Hack"?, .*JetBrains Mono/);

  await field.fill('');
  await field.blur();
  await expect.poll(() => documentText(page)).not.toMatch(/fontFamily/);
  await expect.poll(family).not.toContain('Hack');

  await request.put('/api/layouts', { data: { value: '' } });
});

/** Every byte posted to the terminal, as text, from now on. */
function recordInput(page: Page) {
  const sent: number[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/input'))
      sent.push(...((JSON.parse(r.postData() ?? '{}').data ?? []) as number[]));
  });
  return () => String.fromCharCode(...sent);
}

const paste = (page: Page, text: string) =>
  page
    .locator('.xterm-helper-textarea')
    .first()
    .evaluate((ta, t) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', t);
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
    }, text);

test('lines pasted into a program that would run them are asked about first', async ({
  page,
  request,
}) => {
  await request.put('/api/layouts', { data: { value: '' } });
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openTerminal(page);
  const sent = recordInput(page);

  // `cat` reads lines with no bracketed paste: a pasted line runs as it lands.
  await page.keyboard.type('cat', { delay: 25 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);

  await paste(page, 'first-pasted\nsecond-pasted\n');
  await expect(page.getByTestId('paste-confirm')).toBeVisible();
  await expect(page.getByTestId('paste-confirm')).toContainText('second-pasted');
  await page.getByTestId('paste-cancel').click();
  await expect(page.getByTestId('paste-confirm')).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(sent(), 'a cancelled paste sends nothing').not.toContain('first-pasted');

  await paste(page, 'first-pasted\nsecond-pasted\n');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('paste-confirm')).toHaveCount(0);
  await expect.poll(sent).toContain('first-pasted\rsecond-pasted');

  // Back at the shell's prompt, which turns bracketed paste on: nothing to ask, the shell
  // receives one block and does not run it.
  await page.keyboard.press('Control+C');
  await page.waitForTimeout(500);
  await paste(page, 'echo a\necho b');
  await expect.poll(sent).toContain('\x1b[200~echo a\recho b\x1b[201~');
  await expect(page.getByTestId('paste-confirm')).toHaveCount(0);
  await page.keyboard.press('Control+C');

  // And switched off in the document, nothing is asked anywhere.
  await request.put('/api/layouts', { data: { value: '[terminal]\npasteConfirm = false\n' } });
  await page.reload();
  await openTerminal(page);
  const after = recordInput(page);
  await page.keyboard.type('cat', { delay: 25 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  await paste(page, 'unasked-one\nunasked-two\n');
  await expect.poll(after).toContain('unasked-one\runasked-two');
  await expect(page.getByTestId('paste-confirm')).toHaveCount(0);
  await page.keyboard.press('Control+C');

  await request.put('/api/layouts', { data: { value: '' } });
});
