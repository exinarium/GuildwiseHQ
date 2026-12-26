import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../docs/design/v2');
const PROTOTYPE = pathToFileURL(resolve(DIR, 'GW2-prototype.html')).href;

const FILES = [
  'GW2-00-START-HERE.md',
  'GW2-01-SPEC.md',
  'GW2-02-SCREENS.md',
  'GW2-03-DESIGN-NOTES.md',
  'GW2-04-BUILD-CARDS.md',
  'GW2-05-DESIGN-SYSTEM.md',
  'GW2-boards-1-first-run.pdf',
  'GW2-boards-2-new-project.pdf',
  'GW2-boards-3-working-day.pdf',
  'GW2-boards-4-settings.pdf',
  'GW2-boards-5-phone-and-watch.pdf',
  'GW2-boards-png.zip',
  'GW2-prototype-source.zip',
  'GW2-prototype.html',
  'GW2-round1-boards-corrected.zip',
];

// Later additions to the set (the Ada policy screens); the README of the original 15 does not list them.
const EXTRA_FILES = ['GW2-06-ADA-POLICY-SCREENS.md', 'GW2-06-ada-policy-boards.html'];

test('the design folder holds the design files and the README, nothing else', () => {
  expect(
    readdirSync(DIR)
      .filter((n) => !n.startsWith('.'))
      .sort(),
  ).toEqual([...FILES, ...EXTRA_FILES, 'README.md'].sort());
  for (const f of [...FILES, ...EXTRA_FILES])
    expect(readFileSync(resolve(DIR, f)).length, f).toBeGreaterThan(0);
  const readme = readFileSync(resolve(DIR, 'README.md'), 'utf8');
  for (const f of FILES) expect(readme, `README lists ${f}`).toContain(f);
  expect(readme).toContain('file://');
});

test('the prototype renders and navigates offline over file://', async ({ page }) => {
  const blocked: string[] = [];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('file://') || url.startsWith('data:') || url.startsWith('about:'))
      return route.continue();
    blocked.push(url);
    return route.abort();
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(PROTOTYPE);
  await expect(page.locator('#pbar')).toBeVisible();
  await expect(page.locator('#scroll')).not.toBeEmpty();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/welcome');
  const first = await page.locator('#scroll').innerText();
  expect(first.trim().length).toBeGreaterThan(20);

  // hash routes navigate
  for (const route of ['/home', '/desk', '/welcome']) {
    await page.evaluate((r) => {
      location.hash = r;
    }, route);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#${route}`);
    await expect(page.locator('#scroll')).not.toBeEmpty();
  }
  // clicking inside the prototype changes screen too
  await page.evaluate(() => {
    location.hash = '/welcome';
  });
  const before = await page.locator('#scroll').innerText();
  await page.locator('#scroll button, #scroll a').first().click();
  await expect
    .poll(
      async () =>
        (await page.locator('#scroll').innerText()) !== before ||
        (await page.evaluate(() => location.hash)) !== '#/welcome',
    )
    .toBe(true);

  expect(errors).toEqual([]);
  // Only the web-font stylesheet may be requested; the prototype works without it.
  for (const u of blocked)
    expect(u, 'unexpected network request').toMatch(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//);
  console.log('blocked requests:', JSON.stringify(blocked));

  expect(
    createHash('sha256')
      .update(readFileSync(resolve(DIR, 'GW2-prototype.html')))
      .digest('hex'),
  ).toBe('dc2378793f3f4b32687ebe34ae623f98a742fa0405bcadfea9e34c9dc28b5f86');
});
