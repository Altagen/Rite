import { test, expect, type Page } from '@playwright/test';
import { openSettings } from './support/headerBar';

/**
 * COMPATIBLE RENDERING, offered by the Linux desktop shell only.
 *
 * The shell injects `__RITE_RENDERING__` on Linux and nowhere else (`rendering.rs`), with
 * `__RITE_TOKEN__` and the `device.json` snapshot. An init script plays the shell: the
 * switch shows only with both, writes `device.json` over IPC, and reads back from the
 * snapshot the next launch injects.
 */

type Shell = {
  rendering?: { active: boolean; fromEnv: boolean };
  device?: Record<string, string>;
};

async function launch(page: Page, shell: Shell | null) {
  if (shell) {
    await page.addInitScript((s: Shell) => {
      const w = window as unknown as Record<string, unknown>;
      w.__RITE_TOKEN__ = 'e2e-native';
      w.__RITE_DEVICE__ = { ...(s.device ?? {}) };
      if (s.rendering) w.__RITE_RENDERING__ = s.rendering;
      const sent: string[] = [];
      w.__E2E_IPC__ = sent;
      w.ipc = { postMessage: (m: string) => sent.push(m) };
    }, shell);
  }
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openSettings(page);
  await page.getByTestId('settings-dialog').getByRole('button', { name: 'System' }).click();
}

const toggle = (page: Page) => page.getByTestId('compatible-rendering');

test('the Linux shell offers the switch, off by default, and saves it to device.json', async ({
  page,
}) => {
  await launch(page, { rendering: { active: false, fromEnv: false } });
  await expect(toggle(page)).toBeVisible();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'false');
  await expect(toggle(page)).toContainText('Applies at the next launch');

  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  const sent = await page.evaluate(() =>
    ((window as unknown as { __E2E_IPC__: string[] }).__E2E_IPC__ ?? []).map((m) => JSON.parse(m)),
  );
  expect(sent).toContainEqual({
    type: 'device-set',
    key: 'rite.compatible-rendering',
    value: 'true',
  });

  await toggle(page).click();
  const last = await page.evaluate(() => {
    const s = (window as unknown as { __E2E_IPC__: string[] }).__E2E_IPC__;
    return JSON.parse(s[s.length - 1]);
  });
  expect(last).toEqual({ type: 'device-set', key: 'rite.compatible-rendering', value: null });
});

test('the next launch reads the saved switch back', async ({ page }) => {
  await launch(page, {
    rendering: { active: true, fromEnv: false },
    device: { 'rite.compatible-rendering': 'true' },
  });
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  await expect(toggle(page)).toBeEnabled();
});

test('a variable set in the environment wins and the switch says so', async ({ page }) => {
  await launch(page, { rendering: { active: true, fromEnv: true } });
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  await expect(toggle(page)).toBeDisabled();
  await expect(toggle(page)).toContainText('WEBKIT_DISABLE_DMABUF_RENDERER');
});

test('a desktop shell off Linux does not offer it', async ({ page }) => {
  await launch(page, {});
  await expect(page.getByTestId('system-shell')).toBeVisible();
  await expect(toggle(page)).toHaveCount(0);
});

test('a browser does not offer it', async ({ page }) => {
  await launch(page, null);
  await expect(page.getByTestId('system-shell')).toBeVisible();
  await expect(toggle(page)).toHaveCount(0);
});
