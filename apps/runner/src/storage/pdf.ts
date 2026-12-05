import { existsSync } from 'node:fs';
import {
  chromiumPlatformPinned,
  type RunnerChromiumStatus,
  runnerChromiumStatus,
} from '../toolchain/playwright.ts';
import type { Platform } from '../toolchain/types.ts';
import { toolchainsRoot } from '../toolchain/user-install.ts';

/** Why a PDF copy could not be made. The code is all that is ever logged or returned: never the HTML. */
export type PdfFailure = 'pdf_unavailable' | 'pdf_failed' | 'pdf_timeout';

/** Why the renderer cannot start (local detail only; the wire carries the code). */
export type PdfUnavailableReason = 'unpinned' | 'missing' | 'untrusted' | 'launch';

export class PdfError extends Error {
  constructor(
    readonly code: PdfFailure,
    /** A fixed string the runner writes itself: never HTML or answer text. */
    readonly detail?: string,
    readonly reason?: PdfUnavailableReason,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'PdfError';
  }
}

export type PdfStatus =
  | { ready: true; version?: string; executablePath: string; browsersPath: string; browserVersion?: string }
  | { ready: false; reason: 'unpinned' | 'missing' | 'untrusted'; detail: string; browsersPath?: string };

export interface PdfRenderer {
  /** HTML in, PDF bytes out. Throws PdfError. Never logs or returns the HTML in an error. */
  render(html: string, signal: AbortSignal): Promise<Buffer>;
  /** Where the verified shared browser is. The renderer never downloads one. */
  status(): Promise<PdfStatus>;
  close(): Promise<void>;
}

/** What the PDF renderer's status means in words (doctor and `pdf-renderer status`). */
export function pdfStatusText(st: PdfStatus): string {
  if (st.ready)
    return `ready (Chrome Headless Shell${st.browserVersion ? ` ${st.browserVersion}` : ''}, shared verified copy in ${st.browsersPath})`;
  if (st.reason === 'missing')
    return 'missing — run guildwise-runner pdf-renderer install (the runner also installs it on start); PDF copies of form answers stay off until then';
  return `${st.detail}: PDF copies of form answers stay off`;
}

export interface ChromiumPdfOptions {
  /** The Guildwise tool folder: the browser is <root>/playwright-browsers/chromium_headless_shell-<rev>. */
  toolchainsRoot?: string;
  /** Why the shared copy must not be launched now (the tool folder changed), or null. Default: always usable. */
  untrusted?: () => string | null;
  /** Test seam: where the runner's pinned build is (default runnerChromiumStatus). */
  locate?: () => RunnerChromiumStatus;
  /** Test seam: a browser binary at this path instead of the located one. */
  executablePath?: string;
  /** The browser is closed after this long without a render (default 10 minutes). */
  idleMs?: number;
  /** Renders in parallel (default 2). */
  maxConcurrent?: number;
}

// Only the parts of playwright-core the renderer touches.
interface PwPage {
  setContent(html: string, o: { waitUntil: 'load'; timeout: number }): Promise<void>;
  emulateMedia(o: { media: 'print' }): Promise<void>;
  pdf(o: Record<string, unknown>): Promise<Buffer>;
}
interface PwContext {
  route(url: string, h: (r: { abort(): Promise<void> }) => unknown): Promise<void>;
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwBrowser {
  newContext(o: Record<string, unknown>): Promise<PwContext>;
  close(): Promise<void>;
  isConnected(): boolean;
  version(): string;
  on(ev: 'disconnected', h: () => void): void;
}
interface PwModule {
  chromium: {
    launch(o: Record<string, unknown>): Promise<PwBrowser>;
    executablePath(): string;
  };
}

const LAUNCH_ARGS = [
  '--disable-gpu',
  '--no-first-run',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-component-update',
  '--disable-default-apps',
];

const FOOTER =
  '<div style="font-size:8px;width:100%;text-align:center"><span class="pageNumber"></span> / <span class="totalPages"></span></div>';

/** Loads playwright-core on demand so a runner without a browser never pays for it. */
async function loadPlaywright(browsersPath: string): Promise<PwModule> {
  // playwright-core reads the variable when it loads; keep it out of the runner-wide environment
  // so child processes (other Playwright runs, toolchain commands) are not redirected.
  const had = Object.hasOwn(process.env, 'PLAYWRIGHT_BROWSERS_PATH');
  const old = process.env.PLAYWRIGHT_BROWSERS_PATH;
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersPath;
  try {
    const name = 'playwright-core';
    return (await import(name)) as unknown as PwModule;
  } finally {
    if (had) process.env.PLAYWRIGHT_BROWSERS_PATH = old;
    else delete process.env.PLAYWRIGHT_BROWSERS_PATH;
  }
}

/** Chrome Headless Shell through playwright-core: prints the received HTML with scripts and network off. */
export function chromiumPdfRenderer(o: ChromiumPdfOptions = {}): PdfRenderer {
  const idleMs = o.idleMs ?? 10 * 60_000;
  const maxConcurrent = o.maxConcurrent ?? 2;
  let browser: PwBrowser | undefined;
  let launching: Promise<PwBrowser> | undefined;
  let idle: NodeJS.Timeout | undefined;
  let running = 0;
  const waiters: Array<() => void> = [];

  const acquire = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new PdfError('pdf_timeout'));
      if (running < maxConcurrent) {
        running++;
        return resolve();
      }
      const go = () => {
        signal.removeEventListener('abort', onAbort);
        running++;
        resolve();
      };
      const onAbort = () => {
        const i = waiters.indexOf(go);
        if (i >= 0) waiters.splice(i, 1);
        reject(new PdfError('pdf_timeout'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      waiters.push(go);
    });
  const release = () => {
    running--;
    waiters.shift()?.();
  };

  const armIdle = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      if (running === 0) void close();
      else armIdle();
    }, idleMs);
    idle.unref?.();
  };

  /** The one place that decides where the browser is: the verified shared copy, or why there is none. */
  function resolveBrowser(): PdfStatus {
    const root = o.toolchainsRoot ?? toolchainsRoot();
    if (o.executablePath)
      return existsSync(o.executablePath)
        ? { ready: true, executablePath: o.executablePath, browsersPath: root }
        : { ready: false, reason: 'missing', detail: 'the browser binary is missing' };
    const s = (o.locate ?? (() => runnerChromiumStatus({ root })))();
    if (!s.supported) {
      return {
        ready: false,
        reason: 'unpinned',
        detail: chromiumPlatformPinned(process.platform as Platform, process.arch)
          ? `no verified Chromium for this runner: ${s.reason}`
          : `no verified Chromium for this platform (${process.platform}-${process.arch})`,
      };
    }
    if (!s.installed || !existsSync(s.executablePath))
      return {
        ready: false,
        reason: 'missing',
        detail: `the verified Chromium ${s.browserVersion} (revision ${s.revision}) is not in ${s.browsersPath} yet`,
        browsersPath: s.browsersPath,
      };
    const bad = o.untrusted?.();
    if (bad) return { ready: false, reason: 'untrusted', detail: bad, browsersPath: s.browsersPath };
    return {
      ready: true,
      executablePath: s.executablePath,
      browsersPath: s.browsersPath,
      browserVersion: s.browserVersion,
    };
  }

  async function launch(): Promise<PwBrowser> {
    if (browser?.isConnected()) return browser;
    launching ??= (async () => {
      let pw: PwModule;
      try {
        const st = resolveBrowser();
        if (!st.ready) throw new PdfError('pdf_unavailable', st.detail, st.reason);
        pw = await loadPlaywright(st.browsersPath);
        const b = await pw.chromium.launch({
          headless: true,
          args: LAUNCH_ARGS,
          executablePath: st.executablePath,
        });
        b.on('disconnected', () => {
          if (browser === b) browser = undefined;
        });
        browser = b;
        return b;
      } catch (err) {
        if (err instanceof PdfError) throw err;
        throw new PdfError('pdf_unavailable', 'the browser did not start', 'launch');
      } finally {
        launching = undefined;
      }
    })();
    return launching;
  }

  async function close(): Promise<void> {
    if (idle) clearTimeout(idle);
    idle = undefined;
    const b = browser;
    browser = undefined;
    try {
      await b?.close();
    } catch {
      // already gone
    }
  }

  return {
    async render(html, signal) {
      await acquire(signal);
      try {
        const b = await launch();
        const timeout = 30_000;
        let ctx: PwContext | undefined;
        const work = (async () => {
          ctx = await b.newContext({
            javaScriptEnabled: false,
            offline: true,
            serviceWorkers: 'block',
            acceptDownloads: false,
          });
          // Every request is refused; an embedded data: image is not routed and still loads.
          await ctx.route('**/*', (r) => r.abort());
          const page = await ctx.newPage();
          await page.setContent(html, { waitUntil: 'load', timeout });
          await page.emulateMedia({ media: 'print' });
          return await page.pdf({
            format: 'A4',
            printBackground: true,
            preferCSSPageSize: true,
            displayHeaderFooter: true,
            headerTemplate: '<span></span>',
            footerTemplate: FOOTER,
          });
        })();
        const aborted = new Promise<never>((_, reject) => {
          const fire = () => reject(new PdfError('pdf_timeout'));
          if (signal.aborted) fire();
          else signal.addEventListener('abort', fire, { once: true });
        });
        try {
          const pdf = await Promise.race([work, aborted]);
          return Buffer.from(pdf);
        } finally {
          work.catch(() => undefined);
          try {
            await ctx?.close();
          } catch {
            // browser already gone
          }
        }
      } catch (err) {
        if (err instanceof PdfError) throw err;
        if (signal.aborted) throw new PdfError('pdf_timeout');
        if (browser && !browser.isConnected()) browser = undefined;
        throw new PdfError('pdf_failed');
      } finally {
        release();
        if (browser) armIdle();
      }
    },

    async status() {
      try {
        const st = resolveBrowser();
        return st.ready && browser ? { ...st, version: browser.version() } : st;
      } catch {
        return { ready: false, reason: 'missing', detail: 'the browser state could not be read' };
      }
    },

    close,
  };
}
