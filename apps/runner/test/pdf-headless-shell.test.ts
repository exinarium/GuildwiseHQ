import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as pdfModule from '../src/storage/pdf.ts';
import { chromiumPdfRenderer, PdfError } from '../src/storage/pdf.ts';
import type { RunnerChromiumStatus } from '../src/toolchain/playwright.ts';

/**
 * The renderer never downloads: it finds the verified shared copy (<tool folder>/playwright-browsers) that the
 * checksum-verified installer put there, or says why there is none.
 */
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'aom-pdfshell-'));
  dirs.push(d);
  return d;
};
const rev = (
  JSON.parse(
    readFileSync(
      join(dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'browsers.json'),
      'utf8',
    ),
  ) as { browsers: Array<{ name: string; revision: string }> }
).browsers.find((b) => b.name === 'chromium-headless-shell')?.revision as string;

const supported = (root: string, installed: boolean): RunnerChromiumStatus => {
  const browsersPath = join(root, 'playwright-browsers');
  return {
    supported: true,
    version: '1.65.0',
    revision: rev,
    browserVersion: '158.0.8127.18',
    installed,
    browsersPath,
    executablePath: join(
      browsersPath,
      `chromium_headless_shell-${rev}`,
      'chrome-headless-shell-linux64',
      'chrome-headless-shell',
    ),
  };
};
const place = (s: RunnerChromiumStatus) => {
  if (!s.supported) return;
  mkdirSync(dirname(s.executablePath), { recursive: true });
  writeFileSync(s.executablePath, '');
};

describe('the PDF renderer uses the verified shared browser', () => {
  it('ready when the shared copy is installed, with the path in the shared cache', async () => {
    const root = tmp();
    const s = supported(root, true);
    place(s);
    const r = chromiumPdfRenderer({ toolchainsRoot: root, locate: () => s });
    const st = await r.status();
    expect(st).toMatchObject({ ready: true, browsersPath: join(root, 'playwright-browsers') });
    expect(st.ready && st.executablePath).toBe((s as { executablePath: string }).executablePath);
    expect(st.ready && st.executablePath).toContain(
      join('playwright-browsers', `chromium_headless_shell-${rev}`),
    );
    await r.close();
  });

  it('missing while the folder has no completion marker or no executable', async () => {
    const root = tmp();
    const r = chromiumPdfRenderer({ toolchainsRoot: root, locate: () => supported(root, false) });
    expect(await r.status()).toMatchObject({ ready: false, reason: 'missing' });
    const s = supported(root, true); // marker says installed, executable absent
    const r2 = chromiumPdfRenderer({ toolchainsRoot: root, locate: () => s });
    expect(await r2.status()).toMatchObject({ ready: false, reason: 'missing' });
  });

  it('unpinned platform: not ready, and render fails as pdf_unavailable with a clear detail and nothing downloaded', async () => {
    const r = chromiumPdfRenderer({
      toolchainsRoot: tmp(),
      locate: () => ({ supported: false, cause: 'platform', reason: 'not managed' }),
    });
    const st = await r.status();
    expect(st).toMatchObject({ ready: false, reason: 'unpinned' });
    expect(!st.ready && st.detail).toContain('until Guildwise is updated');
    const err = await r.render('<p>secret</p>', AbortSignal.timeout(5000)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PdfError);
    expect(err).toMatchObject({ code: 'pdf_unavailable', reason: 'unpinned' });
    expect((err as PdfError).detail).toContain('until Guildwise is updated');
    expect((err as PdfError).message).not.toContain('secret');
  });

  it('a runner version without a pinned build is unpinned too', async () => {
    const r = chromiumPdfRenderer({
      toolchainsRoot: tmp(),
      locate: () => ({ supported: false, cause: 'version', reason: 'no pinned Chromium for 9.9' }),
    });
    expect(await r.status()).toMatchObject({ ready: false, reason: 'unpinned' });
  });

  it('refuses while the tool folder is not trusted', async () => {
    const root = tmp();
    const s = supported(root, true);
    place(s);
    const r = chromiumPdfRenderer({
      toolchainsRoot: root,
      locate: () => s,
      untrusted: () => 'the Guildwise tool folder changed outside Guildwise',
    });
    expect(await r.status()).toMatchObject({ ready: false, reason: 'untrusted' });
    await expect(r.render('<p>x</p>', AbortSignal.timeout(5000))).rejects.toMatchObject({
      code: 'pdf_unavailable',
      reason: 'untrusted',
    });
  });

  it('the renderer has no installer: no install(), no playwright cli helper', async () => {
    expect(chromiumPdfRenderer({ toolchainsRoot: tmp() })).not.toHaveProperty('install');
    expect(pdfModule).not.toHaveProperty('playwrightCli');
    expect(pdfModule).not.toHaveProperty('headlessShellInstalled');
  });

  const cached = join(
    userInfo().homedir,
    '.cache',
    'ms-playwright',
    `chromium_headless_shell-${rev}`,
    'chrome-headless-shell-linux64',
    'chrome-headless-shell',
  );
  it.skipIf(!existsSync(cached))(
    'renders a PDF with an explicit executable (real browser)',
    async () => {
      const r = chromiumPdfRenderer({ executablePath: cached, idleMs: 60_000 });
      try {
        expect((await r.status()).ready).toBe(true);
        const pdf = await r.render('<!doctype html><p>hello</p>', AbortSignal.timeout(30_000));
        expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      } finally {
        await r.close();
      }
    },
    60_000,
  );
});
