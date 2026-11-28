import { test, expect } from '@playwright/test';

/**
 * A character whose bytes arrive in two chunks is still one character.
 *
 * The PTY is read in whatever pieces the kernel hands over, so a chunk can end inside a
 * multi-byte character. Each chunk used to be decoded on its own: `─` (E2 94 80) cut after
 * two bytes became `��`, two cells where the program had counted one. A TUI that redraws
 * by cursor position then drew everything after it one column off, and the cells it
 * believed it had already written kept what was there before — rule lines through the
 * text of Claude Code's prompt box.
 *
 * The sleep between the two printf's puts the halves in separate reads, hence separate
 * terminal-data events.
 */
test('a character split across two output chunks is drawn once', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  const screen = page.locator('.xterm-screen').first();
  await expect(screen).toBeVisible({ timeout: 15_000 });
  await screen.click();

  await page.keyboard.type("printf 'L\\342\\224'; sleep 0.5; printf '\\200R\\n'", { delay: 25 });
  await page.keyboard.press('Enter');

  const rows = page.locator('.xterm-rows');
  await expect(rows).toContainText('L─R', { timeout: 15_000 });
  await expect(rows).not.toContainText('�');
});
