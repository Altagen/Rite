import { test, expect, type Page } from '@playwright/test';
import { createMachine, ensureCollection } from './support/localVault';

/**
 * A dashboard card does not ask to trust a host.
 *
 * The containers and services cards run a command on the machine as soon as its dashboard
 * opens, and again on a timer. In strict mode an unknown host key used to raise the trust
 * dialog from there — over the dashboard, unasked, once per refresh, which is why the other
 * dashboard specs switch to TOFU first. The key is verified exactly as before; what changed
 * is that the card says so and the dialog waits for a terminal, which is where a person
 * asks to connect.
 */

const card = (page: Page, name: string) => page.getByRole('heading', { name, exact: true });

test('an unknown host key stops a dashboard card without raising the trust dialog', async ({
  page,
  request,
}) => {
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'strict' } });
  const collection = await ensureCollection(request, 'e2e-host-key-probes');
  // A loopback name nothing else in the suite uses, so the key is unknown whatever ran first.
  const name = `e2e-probe-untrusted-${Date.now()}`;
  await createMachine(request, collection, { name, hostname: '127.0.0.6' });

  await page.goto('/');
  await page.getByText(name).click();
  await expect(card(page, 'Containers')).toBeVisible({ timeout: 30_000 });
  await expect(
    page.getByText('host key not trusted yet — open a terminal on this machine to verify it'),
  ).toHaveCount(2, { timeout: 30_000 });
  await expect(page.getByText('Unknown host key')).toHaveCount(0);

  // Nothing was trusted on the way.
  const trusted = (await (await request.get('/api/ssh/host-keys')).json()) as { host: string }[];
  expect(trusted.some((h) => h.host === '127.0.0.6')).toBe(false);
});
