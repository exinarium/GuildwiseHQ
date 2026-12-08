import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface PngJob {
  html: string;
  width: number;
  height: number;
  out: string;
  /**
   * Render in a locked-down context: JavaScript off, offline, service workers blocked and every
   * network request aborted (and counted). Leave unset for the existing scene and thumbnail pages.
   */
  locked?: boolean;
}

export interface PngResult {
  out: string;
  /** URLs the page tried to load and that were refused (locked jobs only; always empty otherwise). */
  blockedRequests: string[];
}

/** Renders HTML pages to PNG files with Playwright's Chromium (the browser Playwright installs, or CHROMIUM_PATH). */
export async function renderPngs(jobs: PngJob[]): Promise<PngResult[]> {
  if (!jobs.length) return [];
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    executablePath: process.env.AOM_CHROMIUM_PATH || undefined,
    args: ['--font-render-hinting=none'],
  });
  const results: PngResult[] = [];
  try {
    for (const job of jobs) {
      const viewport = { width: job.width, height: job.height };
      if (!job.locked) {
        const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
        try {
          await page.setContent(job.html, { waitUntil: 'load' });
          mkdirSync(dirname(job.out), { recursive: true });
          await page.screenshot({ path: job.out, type: 'png' });
        } finally {
          await page.close();
        }
        results.push({ out: job.out, blockedRequests: [] });
        continue;
      }
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        javaScriptEnabled: false,
        offline: true,
        serviceWorkers: 'block',
        acceptDownloads: false,
      });
      const blocked: string[] = [];
      try {
        await ctx.route('**/*', (route) => {
          blocked.push(route.request().url());
          return route.abort();
        });
        const page = await ctx.newPage();
        await page.setContent(job.html, { waitUntil: 'load' });
        mkdirSync(dirname(job.out), { recursive: true });
        await page.screenshot({ path: job.out, type: 'png' });
      } finally {
        await ctx.close();
      }
      results.push({ out: job.out, blockedRequests: blocked });
    }
  } finally {
    await browser.close();
  }
  return results;
}
