import { expect, test } from '@playwright/test';
import { storagePath } from '../support/api.ts';

// A fresh load of the production web app, served with the server's normal CSP, logs no CSP violation and no
// refused-eval message (zod runs in jitless mode). Needs only the pairing spec (member, project TOY).
async function watch(page: import('@playwright/test').Page) {
  const bad: string[] = [];
  const isBad = (t: string) => /content security policy|unsafe-eval|refused to evaluate/i.test(t);
  page.on('console', (m) => {
    if (isBad(m.text())) bad.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => {
    if (isBad(e.message)) bad.push(`pageerror: ${e.message}`);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.error(`Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI} @${e.sourceFile}:${e.lineNumber}:${e.columnNumber} sample=${e.sample}`);
    });
  });
  return bad;
}

test('the login page loads with no CSP violation and the CSP keeps unsafe-eval out of script-src', async ({
  browser,
}) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const bad = await watch(page);
  const res = await page.goto('/login');
  const csp = res?.headers()['content-security-policy'] ?? '';
  expect(csp).toContain('script-src');
  const scriptSrc = csp.split(';').find((d) => d.trim().startsWith('script-src')) ?? '';
  expect(scriptSrc).not.toContain('unsafe-eval');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('input').first()).toBeVisible();
  expect(bad).toEqual([]);
  await ctx.close();
});

test.describe('signed in', () => {
  test.use({ storageState: storagePath('member') });
  test('the project home loads with no CSP violation', async ({ page }) => {
    const bad = await watch(page);
    await page.goto('/p/TOY');
    await expect(page.getByTestId('project-tab-overview').first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(bad).toEqual([]);
  });
});
