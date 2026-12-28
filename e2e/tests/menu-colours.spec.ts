import { type Browser, expect, type Page, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { ADMIN, shotPath } from '../support/env.ts';

// The menu follows the mode: a light menu in light mode, a dark one in dark mode, switched at runtime without a reload.
// Values are the ones of the design system (GW2-05). Needs only the seeded accounts.

async function signedIn(
  browser: Browser,
  viewport: { width: number; height: number },
  scheme?: 'dark' | 'light',
) {
  const state = await (await apiAs(ADMIN.email, ADMIN.password)).storageState();
  const ctx = await browser.newContext({ viewport, storageState: state, colorScheme: scheme ?? 'light' });
  return ctx.newPage();
}

const css = (page: Page, selector: string, prop: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);

const setTheme = (page: Page, theme: 'light' | 'dark') =>
  page.evaluate((t) => {
    document.documentElement.dataset.theme = t;
  }, theme);

test('desktop: light menu in light mode, dark menu in dark mode, switched without a reload', async ({
  browser,
}) => {
  const page = await signedIn(browser, { width: 1280, height: 800 });
  await page.addInitScript(() => localStorage.setItem('guildwise-theme', 'light'));
  await page.goto('/desk');
  const side = page.getByRole('complementary');
  await expect(side).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __marker: string }).__marker = 'same-document';
  });
  await setTheme(page, 'light');
  await expect(side).toHaveCSS('background-color', 'rgb(233, 236, 242)');
  const link = side.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Projects' });
  await expect(link).toHaveCSS('color', 'rgb(59, 66, 82)');
  // the search field is white on the light menu
  await expect(page.getByTestId('sidebar-search')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  // hover
  await link.hover();
  await expect(link).toHaveCSS('background-color', /rgba?\(255, 255, 255/);
  await page.screenshot({ path: shotPath('menu-light-hover.png'), fullPage: false });
  // keyboard focus ring (#3446d9)
  await side.getByRole('link', { name: 'Home' }).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect
    .poll(() =>
      page.evaluate(() => {
        const el = document.activeElement as HTMLElement;
        return el?.closest('aside') ? getComputedStyle(el).outlineColor : 'focus left the menu';
      }),
    )
    .toBe('rgb(52, 70, 217)');
  await page.screenshot({ path: shotPath('menu-light-focus.png') });
  // selected item shows the brand bar
  await page.goto('/projects');
  const selected = side.getByRole('link', { name: 'Projects' });
  await expect(selected).toHaveAttribute('aria-current', 'page');
  await expect(selected).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.screenshot({ path: shotPath('menu-light-selected.png') });

  // runtime switch to dark: no reload
  await page.evaluate(() => {
    (window as unknown as { __marker: string }).__marker = 'same-document';
  });
  await setTheme(page, 'dark');
  await expect(side).toHaveCSS('background-color', 'rgb(11, 15, 24)');
  await expect(selected).toHaveCSS('color', 'rgb(243, 245, 249)');
  expect(await page.evaluate(() => (window as unknown as { __marker?: string }).__marker)).toBe(
    'same-document',
  );
  // the logo swaps to the white mark
  const imgs = await side
    .locator('img')
    .evaluateAll((els) =>
      els.map((e) => ({ src: (e as HTMLImageElement).src, shown: getComputedStyle(e).display !== 'none' })),
    );
  expect(imgs.filter((i) => i.shown).some((i) => i.src.includes('dark'))).toBeTruthy();
  await page.screenshot({ path: shotPath('menu-dark-selected.png') });
  await side.getByRole('link', { name: 'Desk' }).hover();
  await page.screenshot({ path: shotPath('menu-dark-hover.png') });
  await page.keyboard.press('Tab');
  await page.screenshot({ path: shotPath('menu-dark-focus.png') });
  // back to light, still no reload
  await setTheme(page, 'light');
  await expect(side).toHaveCSS('background-color', 'rgb(233, 236, 242)');
});

test('following the system setting repaints the menu without a reload', async ({ browser }) => {
  const page = await signedIn(browser, { width: 1280, height: 800 }, 'light');
  await page.goto('/desk');
  const side = page.getByRole('complementary');
  await expect(side).toHaveCSS('background-color', 'rgb(233, 236, 242)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(side).toHaveCSS('background-color', 'rgb(11, 15, 24)');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(side).toHaveCSS('background-color', 'rgb(233, 236, 242)');
});

test('phone menu drawer follows the mode', async ({ browser }) => {
  const page = await signedIn(browser, { width: 390, height: 844 });
  await page.goto('/desk');
  await page.getByTestId('mobile-tabbar').waitFor();
  const open = page.getByRole('button', { name: 'Menu' });
  await open.click();
  const drawer = page.getByRole('dialog').first();
  await expect(page.getByRole('button', { name: 'Close menu' })).toBeVisible();
  const bg = async () =>
    page.getByRole('button', { name: 'Close menu' }).evaluate((el) => {
      const surface = el.closest('.bg-side') as HTMLElement | null;
      return surface ? getComputedStyle(surface).backgroundColor : 'no .bg-side surface';
    });
  await setTheme(page, 'light');
  expect(await bg()).toBe('rgb(233, 236, 242)');
  await page.screenshot({ path: shotPath('menu-phone-light.png') });
  await setTheme(page, 'dark');
  expect(await bg()).toBe('rgb(11, 15, 24)');
  await page.screenshot({ path: shotPath('menu-phone-dark.png') });
  void drawer;
});

test('the sign-in brand panel keeps its dark surface in both modes', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto('/login');
  const panel = page.locator('.bg-ink').first();
  await expect(panel).toHaveCount(1);
  await setTheme(page, 'light');
  await expect(panel).toHaveCSS('background-color', 'rgb(13, 18, 32)');
  await page.screenshot({ path: shotPath('signin-light.png') });
  await setTheme(page, 'dark');
  await expect(panel).toHaveCSS('background-color', 'rgb(8, 11, 18)');
  void css;
});
