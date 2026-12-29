import { expect, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { ADMIN } from '../support/env.ts';

// The settings pages whose own column sits beside a tab strip must never be wider than the window: no sideways page scroll
// at 768, 1024 and 1280 px, and the tab strip scrolls inside itself.
const WIDTHS = [768, 1024, 1280];
const PAGES = ['/settings/org', '/settings/capabilities'];

for (const path of PAGES) {
  for (const width of WIDTHS) {
    test(`${path} does not scroll sideways at ${width} px`, async ({ browser }) => {
      const api = await apiAs(ADMIN.email, ADMIN.password);
      const context = await browser.newContext({
        storageState: await api.storageState(),
        viewport: { width, height: 900 },
      });
      const page = await context.newPage();
      await page.goto(path);
      await expect(page.getByRole('tablist').first()).toBeVisible();
      const m = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        inner: window.innerWidth,
      }));
      expect(m.doc, `document scrollWidth at ${width}`).toBeLessThanOrEqual(m.inner);
      expect(m.body, `body scrollWidth at ${width}`).toBeLessThanOrEqual(m.inner);
      const tabs = await page.getByRole('tablist').first().boundingBox();
      expect(tabs, 'tab strip box').toBeTruthy();
      expect((tabs?.x ?? 0) + (tabs?.width ?? 0)).toBeLessThanOrEqual(m.inner + 1);
      await context.close();
    });
  }
}
