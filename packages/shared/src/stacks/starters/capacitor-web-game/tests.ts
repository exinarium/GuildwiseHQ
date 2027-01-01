/** The project's browser tests: the shell (every game) and the placeholder game (replaced for a real game). */

const SHELL_SPEC = String.raw`import { expect, type Page, test } from '@playwright/test';

/** Lets only the app's own origin through; everything else is recorded and refused. */
async function offline(page: Page, baseURL: string | undefined) {
  const outside: string[] = [];
  const own = new URL(baseURL ?? '').origin;
  await page.context().route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('data:') || url.startsWith('blob:') || new URL(url).origin === own) return route.continue();
    outside.push(url);
    return route.abort();
  });
  return outside;
}

test('starts without a network and asks for nothing outside the app', async ({ page, baseURL }, info) => {
  const outside = await offline(page, baseURL);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  expect(errors).toEqual([]);
  expect(outside).toEqual([]);
  expect(await page.evaluate(() => typeof (window as any).GameShell)).toBe('object');
  const shot = await page.screenshot({ path: 'test-results/screens/' + info.project.name + '.png' });
  await info.attach(info.project.name, { body: shot, contentType: 'image/png' });
});

test('sound starts only after the first touch and stops while hidden', async ({ page, baseURL }) => {
  await offline(page, baseURL);
  await page.goto('/');
  await page.evaluate(() => {
    (window as any).__ctx = new AudioContext();
  });
  const state = () => page.evaluate(() => (window as any).GameShell.audio.state());
  const ctx = () => page.evaluate(() => (window as any).__ctx.state);
  expect((await state()).unlocked).toBe(false);
  expect((await state()).contexts).not.toContain('running');
  const v = page.viewportSize() ?? { width: 300, height: 300 };
  await page.mouse.click(v.width / 2, v.height - 5);
  await expect.poll(ctx).toBe('running');
  expect((await state()).unlocked).toBe(true);
  const visibility = (hidden: boolean) =>
    page.evaluate((h) => {
      Object.defineProperty(document, 'visibilityState', { value: h ? 'hidden' : 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  await visibility(true);
  await expect.poll(ctx).toBe('suspended');
  await visibility(false);
  await expect.poll(ctx).toBe('running');
});

test('the game sits inside the safe areas', async ({ page, baseURL }) => {
  await offline(page, baseURL);
  await page.goto('/');
  const v = page.viewportSize() ?? { width: 1, height: 1 };
  const inset =
    v.width > v.height ? { top: 0, right: 47, bottom: 21, left: 47 } : { top: 47, right: 0, bottom: 34, left: 0 };
  const outside = await page.evaluate((i) => {
    const r = document.documentElement.style;
    r.setProperty('--gw-safe-top', i.top + 'px');
    r.setProperty('--gw-safe-right', i.right + 'px');
    r.setProperty('--gw-safe-bottom', i.bottom + 'px');
    r.setProperty('--gw-safe-left', i.left + 'px');
    const w = window.innerWidth;
    const h = window.innerHeight;
    return [...document.body.children]
      .filter((e) => !(e instanceof HTMLScriptElement) && e.getClientRects().length > 0)
      .map((e) => ({ tag: e.tagName + (e.id ? '#' + e.id : ''), b: e.getBoundingClientRect() }))
      .filter(({ b }) => b.width > 0 && b.height > 0)
      .filter(
        ({ b }) =>
          b.top < i.top - 0.5 || b.left < i.left - 0.5 || b.right > w - i.right + 0.5 || b.bottom > h - i.bottom + 0.5,
      )
      .map(({ tag }) => tag);
  }, inset);
  expect(outside).toEqual([]);
});

test('the grown-up question is off and draws nothing', async ({ page, baseURL }) => {
  await offline(page, baseURL);
  await page.goto('/');
  expect(await page.evaluate(() => (window as any).GameShell.askParent({ reason: 'test' }))).toBe(false);
  await expect(page.locator('.gw-parent')).toHaveCount(0);
});
`;

const GAME_SPEC = String.raw`import { expect, test } from '@playwright/test';

test('the score is kept after a reload', async ({ page }) => {
  await page.goto('/');
  await page.locator('#tap').click();
  await expect(page.locator('#score')).toHaveText('1');
  await page.reload();
  await expect(page.locator('#score')).toHaveText('1');
});
`;

export const TEST_FILES: Readonly<Record<string, string>> = {
  'tests/e2e/shell.spec.ts': SHELL_SPEC,
  'tests/e2e/game.spec.ts': GAME_SPEC,
};
