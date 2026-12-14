import { test, expect } from '@playwright/test';
import { openSettings } from './support/headerBar';
import { ensureCollection, createMachine } from './support/localVault';

/**
 * The label manager, DRIVEN THROUGH THE SCREEN.
 *
 * WHY AT THIS ALTITUDE. The routes were tested and passed while the section did not work:
 * the field applied the per-thing cap to a vocabulary, so the ninth word was dropped and
 * nothing said so. A route test cannot see a word that never reaches it, and the bug was in
 * a field — so the coverage was simply in the wrong place.
 *
 * NO PAGINATION IS ASSERTED HERE ON PURPOSE. The list arrives in one sealed blob and is
 * capped at two hundred, so the manager filters rather than paginates: pages over a list
 * already in memory can hide the row somebody searched for.
 */
test('a label is declared with a colour and a description, and survives a reload', async ({
  page,
  request,
}) => {
  // From a known state: these specs share one vault, so an empty-list assertion is
  // otherwise a claim about which file ran first.
  await request.put('/api/admin/labels', { data: { labels: [] } });
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openSettings(page);
  await page.getByTestId('settings-nav-labels').click();
  await expect(page.getByTestId('label-manager')).toBeVisible();

  // Nothing touched, so there is nothing to write.
  await expect(page.getByTestId('label-manager-save')).toBeDisabled();

  // THE TWO CONTROLS MUST NOT READ AS ONE. A bare text box beside a New button was read
  // as a compose row — type here, press that — so the search says "Search" and carries a
  // magnifier, and New is the only filled button on the row. Held as a test because the
  // mistake was invisible to every assertion that already existed.
  await expect(page.getByTestId('label-manager-search')).toHaveAttribute('placeholder', /^Search/);
  // ONE New button, in the toolbar. A second in the empty state was two controls for one
  // action; what stops the search reading as a compose field is the magnifier, the word
  // "Search", and New being the only filled thing on that row.
  await expect(page.getByTestId('label-manager-new-empty')).toHaveCount(0);
  await expect(page.getByTestId('label-manager-new')).toBeVisible();

  await page.getByTestId('label-manager-new').click();
  await page.getByTestId('label-row-word').fill('pci');
  await page.getByTestId('label-row-description').fill('PCI-DSS in scope');
  // A HEX FIELD AND A FEW SUGGESTIONS, not a pile of pastel circles. Eighteen squares
  // with a slight radius, after a nineteenth that is "no colour" — the same square,
  // struck through, and marked while nothing is chosen — and the field next to a preview
  // that opens Rite's own picker.
  const grid = page.getByTestId('label-row-colour-grid');
  await expect(grid.locator('button')).toHaveCount(19);
  const none = grid.locator('button').first();
  await expect(none).toHaveAttribute('data-testid', 'label-row-colour-clear');
  await expect(none).toHaveAttribute('aria-label', 'No colour');
  await expect(none).toHaveAttribute('aria-pressed', 'true');
  await expect(none).toHaveCSS('border-radius', '3px');
  await expect(grid.locator('button').nth(1)).toHaveCSS('border-radius', '3px');
  await expect(page.getByTestId('label-row-colour-preview')).toHaveCSS('width', '28px');
  await expect(none).toHaveCSS('width', '20px');
  await expect(grid.locator('button').nth(1)).toHaveCSS('width', '20px');
  await expect(page.getByTestId('label-row-colour-hex')).toBeVisible();
  await expect(page.getByTestId('label-row-colour-preview')).toHaveAttribute(
    'aria-haspopup',
    'dialog',
  );

  await page.getByTestId('label-row-colour-c4931b').click();
  await expect(page.getByTestId('label-row-colour-c4931b')).toHaveAttribute('aria-pressed', 'true');
  await expect(none).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('label-row-colour-hex')).toHaveValue('#c4931b');
  await page.getByTestId('label-row-done').click();

  // The row is in the list and the draft makes Save mean something.
  await expect(page.getByTestId('label-row-pci')).toContainText('PCI-DSS in scope');
  await expect(page.getByTestId('label-manager-save')).toBeEnabled();
  await page.getByTestId('label-manager-save').click();

  // IT SAYS IT LANDED. The Save button is only drawn while there is a draft, so a
  // successful write used to make it vanish and nothing else — and a button disappearing
  // is what a button does when pressed, not evidence that the list reached its support.
  // The owner read this screen and could not tell whether anything had been kept.
  await expect(page.getByTestId('label-manager-saved')).toBeVisible();
  await expect(page.getByTestId('label-manager-error')).toHaveCount(0);

  // And it goes away on its own: a mark that stayed would read as the state of the list
  // rather than as the answer to one press.
  await expect(page.getByTestId('label-manager-saved')).toHaveCount(0, { timeout: 5_000 });
  await expect(page.getByTestId('label-manager-save')).toBeDisabled();

  // AND IT IS STILL THERE AFTER A RELOAD, which is the only assertion that proves the row
  // reached its support rather than a React state that looked convincing.
  await page.reload();
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openSettings(page);
  await page.getByTestId('settings-nav-labels').click();
  const row = page.getByTestId('label-row-pci');
  await expect(row).toContainText('PCI-DSS in scope');
  // The colour that was chosen, not the one derived from the text, filling the label; a
  // light colour, so the text on it is dark.
  const chip = row.getByTestId('label-pci');
  await expect(chip.locator('span').first()).toHaveCSS('background-color', 'rgb(196, 147, 27)');
  await expect(chip).toHaveAttribute('data-text', 'dark');
});

/** The instance's list as the server returns it. */
async function stored(request: import('@playwright/test').APIRequestContext) {
  const body = (await (await request.get('/api/labels')).json()) as {
    labels: (string | { label: string; color?: string })[];
  };
  return body.labels;
}

async function openManager(page: import('@playwright/test').Page) {
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openSettings(page);
  await page.getByTestId('settings-nav-labels').click();
  await expect(page.getByTestId('label-manager')).toBeVisible();
}

/**
 * ANY COLOUR, NOT ONLY A SUGGESTED ONE. The field takes `#rrggbb` with or without the `#`
 * and in either case, and what is stored is the one shape: lower-case, with the `#`.
 */
test('a colour typed as hex is saved, folded, and fills the chip', async ({ page, request }) => {
  await request.put('/api/admin/labels', { data: { labels: [] } });
  await openManager(page);
  await page.getByTestId('label-manager-new').click();
  await page.getByTestId('label-row-word').fill('hexword');
  await page.getByTestId('label-row-colour-hex').fill('AB12CD');
  await expect(page.getByTestId('label-row-colour-preview')).toHaveCSS(
    'background-color',
    'rgb(171, 18, 205)',
  );
  // Not a suggestion, so none is marked.
  await expect(
    page.getByTestId('label-row-colour-grid').locator('[aria-pressed="true"]'),
  ).toHaveCount(0);
  await page.getByTestId('label-row-done').click();
  await page.getByTestId('label-manager-save').click();
  await expect(page.getByTestId('label-manager-error')).toHaveCount(0);
  await expect.poll(() => stored(request)).toEqual([{ label: 'hexword', color: '#ab12cd' }]);

  await page.reload();
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openSettings(page);
  await page.getByTestId('settings-nav-labels').click();
  const chip = page.getByTestId('label-row-hexword').getByTestId('label-hexword');
  await expect(chip.locator('span').first()).toHaveCSS('background-color', 'rgb(171, 18, 205)');
  await request.put('/api/admin/labels', { data: { labels: [] } });
});

test('an invalid hex is marked and never saved', async ({ page, request }) => {
  await request.put('/api/admin/labels', { data: { labels: [] } });
  await openManager(page);
  await page.getByTestId('label-manager-new').click();
  await page.getByTestId('label-row-word').fill('badhex');
  const hex = page.getByTestId('label-row-colour-hex');
  for (const bad of ['#12zz45', '#abc', '1234567']) {
    await hex.fill(bad);
    await expect(hex, bad).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByTestId('label-row-colour-invalid')).toBeVisible();
  }
  await page.getByTestId('label-row-done').click();
  await page.getByTestId('label-manager-save').click();
  await expect(page.getByTestId('label-manager-error')).toHaveCount(0);
  // The word is kept, uncoloured: a bare string, as a word nobody coloured is written.
  await expect.poll(() => stored(request)).toEqual(['badhex']);
  await request.put('/api/admin/labels', { data: { labels: [] } });
});

/**
 * THE PICKER IS RITE'S, NOT THE PLATFORM'S. A native colour input opened the desktop's own
 * dialog — the GTK chooser in the shell — in the system's theme. The popover is drawn in
 * Rite's: a square of saturation and brightness over the hue, and a hue strip.
 */
test('the in-app picker sets the colour by dragging, and is saved', async ({ page, request }) => {
  await request.put('/api/admin/labels', { data: { labels: [] } });
  await openManager(page);
  await page.getByTestId('label-manager-new').click();
  await page.getByTestId('label-row-word').fill('picked');
  await expect(page.locator('input[type=color]')).toHaveCount(0);
  await page.getByTestId('label-row-colour-preview').click();
  const area = page.getByTestId('label-row-colour-picker-area');
  await expect(area).toBeFocused();
  // Start on pure red (hue 0), so a point in the square names one exact colour.
  await page.getByTestId('label-row-colour-picker-hex').fill('#ff0000');
  await expect(page.getByTestId('label-row-colour-hex')).toHaveValue('#ff0000');
  // Drag from the top-left corner to the middle: saturation and brightness both 50%.
  const box = (await area.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.25, { steps: 4 });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  // #ff0000 at s 0.5, v 0.5 is #804040; a pixel's rounding either way is allowed.
  await expect(page.getByTestId('label-row-colour-hex')).toHaveValue(/^#(7f|80|81)(3f|40|41){2}$/);
  const picked = await page.getByTestId('label-row-colour-hex').inputValue();
  await expect(area).toHaveAttribute('aria-valuenow', /^(49|50|51)$/);
  await page.getByTestId('label-row-colour-picker-done').click();
  await expect(page.getByTestId('label-row-colour-picker')).toHaveCount(0);
  await expect(page.getByTestId('label-row-colour-preview')).toBeFocused();
  await page.getByTestId('label-row-done').click();
  await page.getByTestId('label-manager-save').click();
  await expect.poll(() => stored(request)).toEqual([{ label: 'picked', color: picked }]);
  await request.put('/api/admin/labels', { data: { labels: [] } });
});

test('the hue strip moves by keyboard, and Escape closes the picker only', async ({
  page,
  request,
}) => {
  await request.put('/api/admin/labels', { data: { labels: [] } });
  await openManager(page);
  await page.getByTestId('label-manager-new').click();
  await page.getByTestId('label-row-word').fill('huey');
  await page.getByTestId('label-row-colour-hex').fill('#ff0000');
  await page.getByTestId('label-row-colour-preview').click();
  const hue = page.getByTestId('label-row-colour-picker-hue');
  await expect(hue).toHaveAttribute('role', 'slider');
  await expect(hue).toHaveAttribute('aria-valuenow', '0');
  await hue.focus();
  // Shift steps by ten: four presses is hue 40, which on full red is #ffaa00.
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowRight');
  await expect(hue).toHaveAttribute('aria-valuenow', '40');
  await page.keyboard.press('ArrowRight');
  await expect(hue).toHaveAttribute('aria-valuenow', '41');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('label-row-colour-hex')).toHaveValue('#ffaa00');
  // The square takes arrows too: down lowers brightness by one step of a hundred.
  await page.getByTestId('label-row-colour-picker-area').focus();
  await page.keyboard.press('Shift+ArrowDown');
  await expect(page.getByTestId('label-row-colour-hex')).toHaveValue('#e69900');

  // Escape closes the popover and gives focus back — and NOT the row under it.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('label-row-colour-picker')).toHaveCount(0);
  await expect(page.getByTestId('label-row-colour-preview')).toBeFocused();
  await expect(page.getByTestId('label-row-word')).toHaveValue('huey');
  await expect(page.getByTestId('label-manager')).toBeVisible();

  // A press outside closes it as well.
  await page.getByTestId('label-row-colour-preview').click();
  await expect(page.getByTestId('label-row-colour-picker')).toBeVisible();
  await page.getByTestId('label-row-word').click();
  await expect(page.getByTestId('label-row-colour-picker')).toHaveCount(0);

  await page.getByTestId('label-row-done').click();
  await page.getByTestId('label-manager-save').click();
  await expect.poll(() => stored(request)).toEqual([{ label: 'huey', color: '#e69900' }]);
  await request.put('/api/admin/labels', { data: { labels: [] } });
});

/**
 * A STORED COLOUR IS NEVER ORPHANED BY THE SUGGESTIONS. One saved before 0.3.2 from the
 * old palette, or typed, shows in the field and the preview with no square selected — and
 * "no colour" takes it back to the word's derived one.
 */
test('a stored colour outside the suggestions shows in the field, and can be cleared', async ({
  page,
  request,
}) => {
  await request.put('/api/admin/labels', {
    data: { labels: [{ label: 'odd', color: '#f7768e' }] },
  });
  await openManager(page);
  await page.getByTestId('label-edit-odd').click();
  await expect(page.getByTestId('label-row-colour-hex')).toHaveValue('#f7768e');
  await expect(page.getByTestId('label-row-colour-preview')).toHaveCSS(
    'background-color',
    'rgb(247, 118, 142)',
  );
  await expect(
    page.getByTestId('label-row-colour-grid').locator('[aria-pressed="true"]'),
  ).toHaveCount(0);

  // "No colour" is a square among the others, and it is the one marked once chosen.
  await expect(page.getByTestId('label-row-colour-clear')).toHaveAttribute('aria-pressed', 'false');
  await page.getByTestId('label-row-colour-clear').click();
  await expect(page.getByTestId('label-row-colour-clear')).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page.getByTestId('label-row-colour-grid').locator('[aria-pressed="true"]'),
  ).toHaveCount(1);
  await expect(page.getByTestId('label-row-colour-hex')).toHaveValue('');
  await page.getByTestId('label-row-done').click();
  await page.getByTestId('label-manager-save').click();
  await expect.poll(() => stored(request)).toEqual(['odd']);
  await request.put('/api/admin/labels', { data: { labels: [] } });
});

test('a scoped label is two segments: the key on its colour, the value on the surface', async ({
  page,
  request,
}) => {
  await request.put('/api/admin/labels', {
    data: { labels: [{ label: 'env::prod', color: '#3d59a1' }, { label: 'team::infra::db' }] },
  });
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openSettings(page);
  await page.getByTestId('settings-nav-labels').click();

  const env = page.getByTestId('label-row-env::prod').getByTestId('label-env::prod');
  const [key, value] = [env.locator('span').nth(0), env.locator('span').nth(1)];
  await expect(key).toHaveText('env');
  await expect(value).toHaveText('prod');
  await expect(key).toHaveCSS('background-color', 'rgb(61, 89, 161)');
  // A deep blue, so the text on it is light.
  await expect(env).toHaveAttribute('data-text', 'light');
  await expect(key).toHaveCSS('color', 'rgb(255, 255, 255)');
  // The value is not filled with the label's colour.
  await expect(value).not.toHaveCSS('background-color', 'rgb(61, 89, 161)');

  // Split at the LAST `::`.
  const team = page.getByTestId('label-row-team::infra::db').getByTestId('label-team::infra::db');
  await expect(team.locator('span').nth(0)).toHaveText('team::infra');
  await expect(team.locator('span').nth(1)).toHaveText('db');

  await request.put('/api/admin/labels', { data: { labels: [] } });
});

/**
 * A VOCABULARY IS NOT A LIST ON ONE THING, and the cap is where that showed.
 *
 * Nine words, because eight would have passed against the per-thing cap this screen used
 * to apply.
 */
test('a vocabulary takes more words than one machine could carry, and filters', async ({
  page,
  request,
}) => {
  const nine = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india'];

  // FROM A KNOWN STATE. This spec shares one server and one vault with the others, so a
  // count is an assertion about which test ran first unless the list is cleared.
  await request.put('/api/admin/labels', { data: { labels: [] } });
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openSettings(page);
  await page.getByTestId('settings-nav-labels').click();

  for (const word of nine) {
    await page.getByTestId('label-manager-new').click();
    await page.getByTestId('label-row-word').fill(word);
    await page.getByTestId('label-row-done').click();
  }
  for (const word of nine) await expect(page.getByTestId(`label-row-${word}`)).toBeVisible();
  await page.getByTestId('label-manager-save').click();
  await expect(page.getByTestId('label-manager-error')).toHaveCount(0);

  // The filter is what replaces pages: a word is found by typing it.
  await page.getByTestId('label-manager-search').fill('india');
  await expect(page.getByTestId('label-row-india')).toBeVisible();
  await expect(page.getByTestId('label-row-alpha')).toHaveCount(0);
  await page.getByTestId('label-manager-search').fill('');
  await expect(page.getByTestId('label-row-alpha')).toBeVisible();

  // And the count says what is left, rather than letting a New button go quiet.
  await expect(page.getByTestId('label-manager-count')).toContainText('191');
});

/**
 * One word per list, because every lookup folds the case and takes the first.
 *
 * Two rows for one word would make the second unreachable — and a refusal with no reason
 * reads as a button that does not work, so the clash says so where it happens.
 */
test('a word already in the list is refused, and says why', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await openSettings(page);
  await page.getByTestId('settings-nav-labels').click();

  await page.getByTestId('label-manager-new').click();
  await page.getByTestId('label-row-word').fill('prod');
  await page.getByTestId('label-row-done').click();

  await page.getByTestId('label-manager-new').click();
  // Typed in another case, because that is the case that gets through a naive check.
  await page.getByTestId('label-row-word').fill('PROD');
  await expect(page.getByTestId('label-row-clash')).toBeVisible();
  await expect(page.getByTestId('label-row-done')).toBeDisabled();
  await page.getByTestId('label-row-cancel').click();
  await expect(page.getByTestId('label-row-prod')).toBeVisible();
});

/**
 * A COLLECTION'S OWN WORDS ARE MANAGED ON THE COLLECTION, in both shells.
 *
 * The scope selector used to do this and it was the wrong answer: it did the job the
 * SURFACE should do, and it put an instance-level list and a per-collection one on one
 * screen. THE SURFACE FOLLOWS THE OWNER — a collection belongs to its members whether a
 * server is in the picture or not, so this half does not move; the instance's list is the
 * half that does (a person's settings locally, the admin console on a server).
 */
test("a collection declares its own words, and sees the instance's as inherited", async ({
  page,
  request,
}) => {
  const collection = await ensureCollection(request, 'e2e-label-surface');
  // A name that does not CONTAIN the collection's: sharing a prefix made one `getByText`
  // match two nodes, which is the test being ambiguous rather than the screen.
  await createMachine(request, collection, { name: 'e2e-vocab-box' });
  // A word owned above this collection, so the inherited half has something to show.
  await request.put('/api/admin/labels', { data: { labels: ['pci'] } });

  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  // The node that opens the collection, by its own handle: clicking the name text lands
  // on whatever child is under the cursor and can toggle instead of open.
  await page.getByTestId('lib-collection-e2e-label-surface').click();

  await page.getByTestId('cview-labels').click();
  const dialog = page.getByTestId('collection-labels-dialog');
  await expect(dialog).toBeVisible();
  // No scope selector: the surface already said which collection, which is the whole
  // reason one screen can serve every scope.
  await expect(dialog.getByTestId('label-manager-scope')).toHaveCount(0);

  // THE INSTANCE'S WORD IS VISIBLE AND NOT EDITABLE HERE — the answer to "where is `pci`
  // declared". Without it somebody declares it a second time, and every lookup folds and
  // takes the first, so the second would do nothing.
  await expect(dialog.getByTestId('label-manager-inherited')).toContainText('pci');
  await expect(dialog.getByTestId('label-row-pci')).toHaveCount(0);

  // And declaring it again is refused, with the reason.
  await dialog.getByTestId('label-manager-new').click();
  await dialog.getByTestId('label-row-word').fill('PCI');
  await expect(dialog.getByTestId('label-row-clash')).toBeVisible();
  await expect(dialog.getByTestId('label-row-done')).toBeDisabled();
  await dialog.getByTestId('label-row-word').fill('client-acme');
  await dialog.getByTestId('label-row-done').click();
  await dialog.getByTestId('label-manager-save').click();
  await expect(dialog.getByTestId('label-manager-error')).toHaveCount(0);

  // Kept, and kept IN the collection: reopening reads it back from the sealed header.
  await dialog.getByTestId('collection-labels-close').click();
  await page.getByTestId('cview-labels').click();
  await expect(page.getByTestId('label-row-client-acme')).toBeVisible();
});

/**
 * THE COLLECTION VIEW'S ACTION ROW HAS TO BE CLICKABLE, which it was not.
 *
 * Found while the labels button refused to open its dialog: a normal click hung and a
 * forced one landed on something else. `elementFromPoint` at each button's centre answered
 * the TERMINAL's tab strip — `relative z-10` with `pb-3 overflow-y-visible` — painting over
 * the top band of a `z-10` overlay. At every window width, and for every button in that
 * row: Board, Members, Check now, and the new one. Pre-existing, and nothing could see it,
 * because no test had ever clicked that row.
 *
 * Held with `elementFromPoint` rather than with a click, because a click that happens to
 * work tomorrow would not say WHY — and what broke was hit-testing, which is the thing
 * this reads directly.
 */
test('every button in a collection header receives its own clicks', async ({ page, request }) => {
  await ensureCollection(request, 'e2e-hit-test');
  await page.goto('/');
  await expect(page.getByTestId('vault-pastille')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('lib-collection-e2e-hit-test').click();
  await expect(page.getByTestId('cview-labels')).toBeVisible();

  // Scoped to the row the buttons are in, found from the one button that has a handle:
  // a sweep over every button on screen also catches the sidebar's nested ones, where a
  // hit on a child is normal and not a defect.
  const covered = await page.evaluate(() => {
    const row = document.querySelector('[data-testid="cview-labels"]')?.parentElement;
    if (!row) return ['no row'];
    const out: string[] = [];
    for (const b of Array.from(row.querySelectorAll('button'))) {
      const r = b.getBoundingClientRect();
      if (r.width === 0) continue;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (hit !== b && !b.contains(hit)) out.push((b.textContent || '').trim().slice(0, 20));
    }
    return out;
  });
  expect(covered).toEqual([]);
});
