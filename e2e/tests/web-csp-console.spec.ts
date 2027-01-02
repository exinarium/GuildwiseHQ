import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { storagePath } from '../support/api.ts';
import { MEMBER, ROOT } from '../support/env.ts';

// A fresh load of the production web app, served with the server's normal CSP, logs no CSP violation and no
// refused-eval message (zod runs in jitless mode). Needs only the pairing spec (member, project TOY).
async function watch(page: Page) {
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
      console.error(
        `Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI} @${e.sourceFile}:${e.lineNumber}:${e.columnNumber} sample=${e.sample}`,
      );
    });
  });
  return bad;
}

/** The script-src directive of a response's CSP; fails when the response has no CSP with a script-src. */
function scriptSrcOf(csp: string): string {
  expect(csp).toContain('script-src');
  return csp.split(';').find((d) => d.trim().startsWith('script-src')) ?? '';
}

/** Records the JavaScript files the page loads, so a check can tell that zod was loaded at all. */
function scripts(page: Page): string[] {
  const seen: string[] = [];
  page.on('response', (r) => {
    if (r.request().resourceType() === 'script') seen.push(new URL(r.url()).pathname);
  });
  return seen;
}

test('the login page loads with no CSP violation and the CSP keeps unsafe-eval out of script-src', async ({
  browser,
}) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const bad = await watch(page);
  const res = await page.goto('/login');
  expect(scriptSrcOf(res?.headers()['content-security-policy'] ?? '')).not.toContain('unsafe-eval');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('input').first()).toBeVisible();
  expect(bad).toEqual([]);
  await ctx.close();
});

test('the login form still validates with zod: invalid input is refused, valid input signs in', async ({
  browser,
}) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const bad = await watch(page);
  const loaded = scripts(page);
  await page.goto('/login');
  const form = page.getByRole('form', { name: 'Sign in' });
  const email = form.getByLabel('Email');
  const password = form.getByLabel('Password', { exact: true });
  const submit = form.getByRole('button', { name: 'Sign in' });

  // nothing filled in: both fields are refused by the schema, nothing is sent
  let posted = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname.startsWith('/api/auth/login')) posted++;
  });
  await submit.click();
  await expect(form.getByText('Enter a valid email address')).toBeVisible();
  await expect(form.getByText('Enter your password')).toBeVisible();

  // a malformed email with a password: only the email is refused
  await email.fill('not-an-email');
  await password.fill('anything');
  await submit.click();
  await expect(form.getByText('Enter a valid email address')).toBeVisible();
  await expect(form.getByText('Enter your password')).toHaveCount(0);

  // a valid email and no password: only the password is refused
  await email.fill(MEMBER.email);
  await password.fill('');
  await submit.click();
  await expect(form.getByText('Enter your password')).toBeVisible();
  await expect(form.getByText('Enter a valid email address')).toHaveCount(0);
  expect(posted).toBe(0);

  // valid input passes the schema and signs in
  await password.fill(MEMBER.password);
  await submit.click();
  await expect(page).not.toHaveURL(/\/login/);
  expect(posted).toBe(1);
  expect(loaded.some((p) => /\/assets\/zod-[^/]+\.js$/.test(p))).toBe(true);
  expect(bad).toEqual([]);
  await ctx.close();
});

test('the public form page loads its own entry with no CSP violation', async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const bad = await watch(page);
  const loaded = scripts(page);
  // an id with no form behind it: the form entry and its zod schemas still load, and the page says the form is gone
  const res = await page.goto('/f/e2e-no-such-form-0000');
  expect(scriptSrcOf(res?.headers()['content-security-policy'] ?? '')).not.toContain('unsafe-eval');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#root')).not.toBeEmpty();
  expect(loaded.some((p) => /\/assets\/form-[^/]+\.js$/.test(p))).toBe(true);
  expect(loaded.some((p) => /\/assets\/zod-[^/]+\.js$/.test(p))).toBe(true);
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

  test('every help article the assistant names opens in the in-app help', async ({ page }) => {
    // the assistant's always-on facts name help articles as `"<title>" help article`
    const facts = readFileSync(join(ROOT, 'docs/assistant/product-facts.md'), 'utf8');
    const named = [...facts.matchAll(/"([^"]+)" help article/g)].map((m) => m[1] ?? '');
    expect(named.length).toBeGreaterThan(0);
    expect(named).not.toContain('Security and safety settings');
    const bad = await watch(page);
    for (const title of named) {
      await page.goto('/help');
      const list = page.getByTestId('help-article-list');
      const link = list.getByRole('link').filter({ has: page.getByText(title, { exact: true }) });
      await expect(link).toHaveCount(1);
      await link.click();
      await expect(page).toHaveURL(/\/help\/[a-z0-9-]+/);
      await expect(page.getByTestId('help-article-title')).toHaveText(title);
      await expect(page.getByTestId('help-article')).toContainText(/\w+/);
    }
    expect(bad).toEqual([]);
  });
});
