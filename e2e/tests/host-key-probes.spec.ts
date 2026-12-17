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

/**
 * Trust names the key the dialog showed (0.3.3). When another key is on hold by the time
 * the answer arrives, nothing is trusted, the route answers 409 with that key, and the
 * dialog shows it in place of the first, marked as changed. The "other key" is made by
 * rewriting the fingerprint of the first answer in flight.
 */
test('trust promotes the key the dialog showed, and shows the one on hold if it moved', async ({
  page,
  request,
}) => {
  await request.put('/api/settings/host_key_verification_mode', { data: { value: 'strict' } });
  await request.put('/api/settings/double_click_connect', { data: { value: 'true' } });
  const collection = await ensureCollection(request, 'e2e-host-key-probes');
  const name = `e2e-trust-moved-${Date.now()}`;
  await createMachine(request, collection, { name, hostname: '127.0.0.9' });
  try {
    const answers: { status: number; fingerprint: string }[] = [];
    let rewrite = true;
    await page.route('**/api/ssh/host-key/accept', async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      const sent = rewrite ? { ...body, fingerprint: 'SHA256:not-the-key-on-hold' } : body;
      rewrite = false;
      const res = await route.fetch({ postData: JSON.stringify(sent) });
      answers.push({ status: res.status(), fingerprint: String(body.fingerprint) });
      await route.fulfill({ response: res });
    });

    await page.goto('/');
    await page.getByText(name).dblclick();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Unknown host key')).toBeVisible({ timeout: 20_000 });
    await dialog.getByRole('button', { name: /trust & connect/i }).click();
    await expect(
      dialog.getByText('Key changed since it was shown — fingerprint to check again'),
    ).toBeVisible({ timeout: 10_000 });
    expect(answers[0].status, 'nothing trusted for a key nobody was shown').toBe(409);
    expect(answers[0].fingerprint, 'the answer named the key shown').toMatch(/^SHA256:/);
    const trusted = (await (await request.get('/api/ssh/host-keys')).json()) as { host: string }[];
    expect(trusted.some((h) => h.host === '127.0.0.9')).toBe(false);

    await dialog.getByRole('button', { name: /trust & connect/i }).click();
    await expect(page.locator('.xterm-rows').last()).toContainText('riteuser@', {
      timeout: 25_000,
    });
    expect(answers[1].status, 'the shown key is trusted').toBeLessThan(300);
  } finally {
    await request.put('/api/settings/double_click_connect', { data: { value: 'false' } });
    await request.delete('/api/ssh/host-keys', { data: { host: '127.0.0.9', port: 2222 } });
  }
});
