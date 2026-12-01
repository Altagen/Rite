import { test, expect } from '@playwright/test';
import { openSettings } from './support/headerBar';
import { createMachine, ensureCollection, SSH } from './support/localVault';

/**
 * What is trusted is listed, and a key can be forgotten (ADR 0021, addendum).
 *
 * Forgetting is what turns a legitimately rotated host key back into a first contact: the
 * changed-key refusal offers no accept, by design. The API half — scoped per member — is in
 * `accounts.spec.ts`; this is the Settings list the person actually uses.
 */
test('a trusted host is listed in Settings, and forgetting it removes the key', async ({
  page,
  request,
}) => {
  // Trust on first use, so connecting once records the harness's key.
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'accept' } });
  const name = `known-hosts-${Date.now()}`;
  await createMachine(request, await ensureCollection(request, 'Known hosts'), { name });

  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Control+Shift+Space');
  await page.getByTestId('palette-input').fill(name);
  await expect(page.getByTestId('palette-row')).toHaveCount(1, { timeout: 15_000 });
  await page.keyboard.press('Enter');
  await expect(page.locator('.xterm-rows')).toContainText(SSH.username, { timeout: 20_000 });

  const trusted = async () =>
    (
      (await (await request.get('/api/ssh/host-keys')).json()) as { host: string; port: number }[]
    ).filter((h) => h.host === SSH.hostname && h.port === SSH.port).length;
  await expect.poll(trusted).toBe(1);

  await openSettings(page);
  await page.getByTestId('settings-nav-ssh').click();
  const row = page.getByTestId('known-host-row').filter({ hasText: `${SSH.hostname}:${SSH.port}` });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('SHA256:');

  await row.getByTestId('known-host-forget').click();
  await expect(row).toHaveCount(0);
  await expect.poll(trusted).toBe(0);
});
