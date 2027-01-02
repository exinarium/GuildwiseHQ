import type { BrowserPage } from './rpc.ts';

/**
 * What the Linux and the macOS browser box share once Chromium runs: the launch flags, the console buffer and the session
 * around Playwright's persistent context.
 */

export const LAUNCH_ARGS = [
  '--disable-gpu',
  '--no-first-run',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-dev-shm-usage',
];
const MAX_CONSOLE = 200;

// Only the parts of playwright-core the browser tool touches.
export interface PwContext {
  pages(): BrowserPage[];
  newPage(): Promise<BrowserPage>;
  on(ev: 'page', h: (p: PwEventPage) => void): void;
  on(ev: 'close', h: () => void): void;
  close(): Promise<void>;
}
interface PwEventPage {
  on(ev: 'console', h: (m: { type(): string; text(): string }) => void): void;
  on(ev: 'pageerror', h: (e: Error) => void): void;
  on(ev: 'requestfailed', h: (r: { url(): string; failure(): { errorText: string } | null }) => void): void;
}
export interface PwChromium {
  chromium: { launchPersistentContext(dir: string, o: Record<string, unknown>): Promise<PwContext> };
}

/** A launched browser: the page and what to close. */
export interface BrowserSession {
  page(): Promise<BrowserPage>;
  consoleLines(all: boolean): string[];
  version: string;
  /** False once the browser exited (it is relaunched on the next command). */
  alive(): boolean;
  close(): Promise<void>;
  /** The command that started the boxed browser, logged once at launch (macOS box only). */
  boxLine?: string;
}

/** The last console lines of a session; `push` is also used for the proxy's refusals. */
export function consoleBuffer(): { push(l: string): void; read(all: boolean): string[] } {
  const lines: string[] = [];
  let seen = 0;
  return {
    push: (l) => {
      lines.push(l.slice(0, 2000));
      if (lines.length > MAX_CONSOLE) {
        lines.shift();
        seen = Math.max(0, seen - 1);
      }
    },
    read: (all) => {
      const out = all ? lines.slice() : lines.slice(seen);
      seen = lines.length;
      return out;
    },
  };
}

/** The session around a launched context: console capture, liveness, and close (then `cleanup`). */
export function contextSession(
  context: PwContext,
  version: string,
  buf: ReturnType<typeof consoleBuffer>,
  cleanup: () => Promise<void>,
): BrowserSession {
  let alive = true;
  const watch = (p: PwEventPage) => {
    p.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') buf.push(`console ${m.type()}: ${m.text()}`);
    });
    p.on('pageerror', (e) => buf.push(`page error: ${e.message}`));
    p.on('requestfailed', (r) =>
      buf.push(`request failed: ${r.url()} (${r.failure()?.errorText ?? 'failed'})`),
    );
  };
  for (const p of context.pages()) watch(p as unknown as PwEventPage);
  context.on('page', watch);
  context.on('close', () => {
    alive = false;
  });
  return {
    version,
    alive: () => alive,
    page: async () => context.pages()[0] ?? (await context.newPage()),
    consoleLines: (all) => buf.read(all),
    close: async () => {
      alive = false;
      await context.close().catch(() => undefined);
      await cleanup();
    },
  };
}
