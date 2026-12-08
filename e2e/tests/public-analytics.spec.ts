import { expect, type Page, test } from '@playwright/test';
import { BASE_URL } from '../support/env.ts';

// Optional analytics tag on public pages (core). Plain core sends no analytics: the real pages carry no tag and keep the
// plain CSP. The loader (/assets/analytics.js) is the core's own route; it is exercised in a browser on a page that
// carries the tag exactly as the server renders it with an extension turned on. Google is never contacted: every Google
// host is intercepted.
const ID = 'G-TEST1234';
const GOOGLE = /(googletagmanager\.com|google-analytics\.com|analytics\.google\.com)/;
const CSP =
  "default-src 'self'; script-src 'self' https://www.googletagmanager.com; connect-src 'self' https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com; img-src 'self' data: https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com";
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>t</title><script src="/assets/analytics.js" data-measurement-id="${ID}"></script></head><body><h1>Public</h1></body></html>`;

async function setup(page: Page) {
  const google: string[] = [];
  const pageViews: string[] = [];
  const violations: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text());
  });
  await page.route(GOOGLE, async (route) => {
    const url = route.request().url();
    google.push(url);
    if (/\/gtag\/js/.test(url)) {
      // a stub gtag.js: sends one hit per page_view found in dataLayer
      return route.fulfill({
        status: 200,
        contentType: 'text/javascript',
        body: `(function(){var d=window.dataLayer||[];for(var i=0;i<d.length;i++){var a=d[i];if(a[0]==='config'){new Image().src='https://region1.google-analytics.com/g/collect?en=page_view&tid='+a[1]+'&dl='+encodeURIComponent(a[2].page_location)+'&as='+a[2].allow_google_signals;}}})();`,
      });
    }
    if (/collect/.test(url) && /en=page_view/.test(url)) pageViews.push(url);
    return route.fulfill({ status: 200, contentType: 'image/gif', body: 'GIF89a' });
  });
  await page.route(`${BASE_URL}/_public-analytics-probe**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      headers: { 'content-security-policy': CSP },
      body: PAGE,
    }),
  );
  return { google, pageViews, violations };
}

test.describe('plain core: no analytics', () => {
  for (const path of ['/blog', '/releases', '/pricing', '/privacy']) {
    test(`${path} has no tag and the plain CSP`, async ({ request }) => {
      const res = await request.get(`${BASE_URL}${path}`);
      const body = await res.text();
      expect(body).not.toContain('analytics.js');
      expect(body).not.toContain('data-measurement-id');
      const csp = res.headers()['content-security-policy'] ?? '';
      expect(csp).not.toMatch(/googletagmanager|google-analytics|analytics\.google/);
      expect(csp).not.toContain("'unsafe-eval'");
      expect(res.headers()['x-aom-analytics']).toBeUndefined();
      expect(res.headers()['x-aom-frame-src']).toBeUndefined();
    });
  }
  test('the app shell, the API and the platform carry no analytics header or CSP', async ({ request }) => {
    for (const path of ['/', '/api/health', '/platform']) {
      const res = await request.get(`${BASE_URL}${path}`);
      expect(res.headers()['x-aom-analytics']).toBeUndefined();
      expect(res.headers()['content-security-policy'] ?? '').not.toMatch(/googletagmanager|google-analytics/);
    }
  });
  test('/assets/analytics.js is served by the core', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/assets/analytics.js`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('javascript');
    expect(await res.text()).toContain('globalPrivacyControl');
  });
});

test.describe('analytics.js in a browser', () => {
  test('loads gtag.js and sends exactly one page_view, with no CSP violation', async ({ page }) => {
    const seen = await setup(page);
    await page.goto(`${BASE_URL}/_public-analytics-probe?utm_source=x&token=secret`);
    await expect.poll(() => seen.pageViews.length).toBe(1);
    await page.waitForTimeout(1500);
    expect(seen.pageViews).toHaveLength(1);
    expect(seen.google.filter((u) => /\/gtag\/js\?id=G-TEST1234/.test(u))).toHaveLength(1);
    expect(seen.pageViews[0]).toContain('as=false');
    expect(seen.pageViews[0]).toContain('utm_source%3Dx');
    expect(seen.pageViews[0]).not.toContain('secret');
    const consent = await page.evaluate(() =>
      // biome-ignore lint/suspicious/noExplicitAny: the page global
      (window as any).dataLayer
        .map((a: ArrayLike<unknown>) => Array.from(a))
        .find((a: unknown[]) => a[0] === 'consent'),
    );
    expect(consent[2]).toEqual({
      analytics_storage: 'granted',
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
    });
    expect(seen.violations).toEqual([]);
  });

  test('Global Privacy Control: no request goes to a Google host', async ({ page }) => {
    const seen = await setup(page);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'globalPrivacyControl', { value: true });
    });
    await page.goto(`${BASE_URL}/_public-analytics-probe`);
    await page.waitForTimeout(2000);
    expect(seen.google).toEqual([]);
    expect(await page.evaluate(() => 'dataLayer' in window)).toBe(false);
  });

  test('Do Not Track: no request goes to a Google host', async ({ page }) => {
    const seen = await setup(page);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'doNotTrack', { value: '1' });
    });
    await page.goto(`${BASE_URL}/_public-analytics-probe`);
    await page.waitForTimeout(2000);
    expect(seen.google).toEqual([]);
    expect(await page.evaluate(() => 'dataLayer' in window)).toBe(false);
  });
});
