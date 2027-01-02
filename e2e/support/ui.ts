import { expect, type Locator, type Page } from '@playwright/test';

/** Workstation rows are collapsed by default: open one (if it is not open yet) and return its card. */
export async function expandWorkstation(card: Locator): Promise<Locator> {
  const toggle = card.getByTestId('workstation-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  return card;
}

/** In the Hire form's "Where may this agent work?" editor: allow exactly the given project (untick the default). */
export async function allowOnlyProject(form: import('@playwright/test').Locator, key: string): Promise<void> {
  await form.getByRole('button', { name: 'Selected projects' }).click();
  const boxes = form.getByTestId('hire-projects').getByRole('checkbox');
  for (const box of await boxes.all()) if (await box.isChecked()) await box.uncheck();
  await form.getByRole('checkbox', { name: `Allow ${key}` }).check();
}

/**
 * Save the journey in the designer and wait for the save itself (the PUT /api/journeys/:id response), not for the
 * "Journey saved" toast: a toast of an earlier save stays on screen for seconds and would satisfy (or, with two toasts,
 * break) the wait before this save is stored.
 */
export async function saveJourneyInDesigner(page: Page, trigger: () => Promise<void>): Promise<void> {
  const put = page.waitForResponse(
    (r) => r.request().method() === 'PUT' && /\/api\/journeys\/[^/?]+$/.test(new URL(r.url()).pathname),
  );
  await trigger();
  expect((await put).ok()).toBe(true);
  // the page has taken the save in (dirty cleared): Save is disabled again
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
}

/**
 * Open a page that is not in the sidebar the way a user does: the Settings entry, then its link under "More pages".
 * `id` is the entry's id in the navigation (workstations, organization, ledger, ...). Works on the desktop sidebar;
 * on a phone open the menu first.
 */
export async function openFromSettings(page: Page, id: string): Promise<void> {
  const link = page.getByTestId(`settings-link-${id}`);
  if (!(await link.isVisible())) {
    await page.getByTestId('nav-settings').click();
    // Settings opens on "Is everything working?"; the pages that left the sidebar are under "More pages"
    await page
      .getByRole('navigation', { name: /^Settings sections/ })
      .getByRole('link', { name: 'More pages' })
      .first()
      .click();
  }
  await link.click();
}

/**
 * The Desk shows one open item beside its list, and which one opens by itself depends on what else waits (a tool
 * install, a workstation notice). Choose ours from the list by its title, wait until it is the open one and return it.
 * Desktop width (list and pane side by side). The caller opens /desk first; calling it again on the same page is fine.
 * Strict: when two rows match, make the title more exact instead of taking the first.
 * `opts.click` replaces the plain row click (the video walk-throughs move their visible pointer first).
 */
export async function openDeskItem(
  page: Page,
  title: string | RegExp,
  opts: { click?: (row: Locator) => Promise<void> } = {},
): Promise<Locator> {
  const exact = typeof title === 'string';
  const row = page.getByTestId('desk-list').getByRole('button', { name: title, exact });
  await (opts.click ? opts.click(row) : row.click());
  await expect(row).toHaveAttribute('aria-current', 'true');
  const item = page.getByTestId('desk-item-pane').getByRole('article', { name: title, exact });
  await expect(item).toBeVisible();
  return item;
}

/**
 * The Desk has drawn its list (or its empty state) and no row has this title: the item is not on the Desk at all,
 * not merely not the open one. Same title rules as openDeskItem (a string is exact).
 */
export async function expectNotOnDesk(page: Page, title: string | RegExp): Promise<void> {
  await expect(page.getByTestId('desk-list').or(page.getByTestId('desk-empty'))).toBeVisible();
  await expect(
    page.getByTestId('desk-list').getByRole('button', { name: title, exact: typeof title === 'string' }),
  ).toHaveCount(0);
}
