import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { IpcRpcResponse } from '@aom/shared';
import { z } from 'zod';
import { safeFileName } from '../testing/tester-env.ts';
import { type BrowserScope, describeScope, urlProblem } from './scope.ts';

/**
 * The `browser` IPC method (`aom browser <op> ...`, docs/RUNNER.md "Runner browser tool"). The runner answers it: the agent
 * never talks to Chromium. No op reads a host file (no upload, no `file://`).
 */
export const BROWSER_OPS = [
  'open',
  'snapshot',
  'click',
  'fill',
  'type',
  'press',
  'wait',
  'screenshot',
  'console',
  'status',
  'close',
] as const;
export type BrowserOp = (typeof BROWSER_OPS)[number];

export const BrowserParamsSchema = z.object({
  op: z.enum(BROWSER_OPS),
  url: z.string().max(4000).optional(),
  selector: z.string().min(1).max(2000).optional(),
  value: z.string().max(20_000).optional(),
  text: z.string().max(2000).optional(),
  key: z.string().min(1).max(100).optional(),
  name: z.string().max(200).optional(),
  fullPage: z.boolean().optional(),
  attach: z.boolean().optional(),
  asText: z.boolean().optional(),
  all: z.boolean().optional(),
  /** Seconds; default 15, at most 60. */
  timeout: z.number().positive().max(60).optional(),
});
export type BrowserParams = z.infer<typeof BrowserParamsSchema>;

export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_OUTPUT = 20_000;
export const MAX_SCREENSHOTS = 20;

// Only the parts of a Playwright page the ops touch (a fake page in the tests).
export interface BrowserLocator {
  click(o: { timeout: number }): Promise<void>;
  fill(v: string, o: { timeout: number }): Promise<void>;
  pressSequentially(t: string, o: { timeout: number }): Promise<void>;
  waitFor(o: { timeout: number; state?: 'visible' }): Promise<void>;
  ariaSnapshot(o: { timeout: number }): Promise<string>;
  innerText(o: { timeout: number }): Promise<string>;
  first(): BrowserLocator;
}
export interface BrowserPage {
  goto(url: string, o: { waitUntil: 'load'; timeout: number }): Promise<{ status(): number } | null>;
  url(): string;
  title(): Promise<string>;
  locator(selector: string): BrowserLocator;
  getByText(text: string): BrowserLocator;
  keyboard: { press(key: string): Promise<void> };
  screenshot(o: { fullPage: boolean; timeout: number; type: 'png' }): Promise<Buffer>;
}

/** What an op needs from the shift's browser session. */
export interface BrowserOpContext {
  page(): Promise<BrowserPage>;
  scope: BrowserScope;
  /** Console errors and warnings, page errors and failed requests: since the last call, or all since the page opened. */
  consoleLines(all: boolean): string[];
  /** `$AOM_E2E_DIR` (screenshots go to `<it>/browser`), or null without one. */
  e2eDir: string | null;
  /** The shift's tmp root: the screenshot folder must resolve inside it. */
  tmpRoot: string;
  /** Attach a written screenshot to the card; returns the line to print. Absent: not attached. */
  attach?: (path: string, root: string) => Promise<string>;
  /** Removes secret values from the output. */
  redact(text: string): string;
  /** Screenshots taken in this shift so far (counted by the caller). */
  screenshots: { taken: number };
  status(): string;
  close(): Promise<void>;
  now?: () => number;
}

const ok = (text: string): IpcRpcResponse => ({ ok: true, result: text });
const fail = (error: string): IpcRpcResponse => ({ ok: false, error });

/** Output cap first, then redaction. */
export function finishOutput(text: string, redact: (s: string) => string): string {
  const capped = text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[cut]` : text;
  return redact(capped);
}

const inside = (root: string, p: string): boolean => {
  const r = relative(root, p);
  return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !r.startsWith(sep));
};

/**
 * Writes a screenshot into `<e2eDir>/browser`, a folder the agent can write: the folder must not be a link and must resolve
 * inside the shift's tmp; the file is created new (`O_EXCL`) and never through a link (`O_NOFOLLOW`).
 */
export function writeScreenshot(
  e2eDir: string,
  tmpRoot: string,
  name: string,
  bytes: Buffer,
  now: number,
): { dir: string; path: string } {
  const dir = join(e2eDir, 'browser');
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir} is not a plain folder`);
  const real = realpathSync(dir);
  if (!inside(realpathSync(tmpRoot), real)) throw new Error(`${dir} is outside this shift's temp folder`);
  const file = join(real, `${safeFileName(name || 'page')}-${now.toString(36)}.png`);
  const fd = openSync(
    file,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
  return { dir: real, path: file };
}

const msg = (err: unknown): string => (err instanceof Error ? err.message.split('\n')[0] : String(err)) ?? '';

/** Answers one `browser` RPC. */
export async function browserRpc(ctx: BrowserOpContext, raw: unknown): Promise<IpcRpcResponse> {
  const parsed = BrowserParamsSchema.safeParse(raw);
  if (!parsed.success)
    return fail(
      `usage: aom browser ${BROWSER_OPS.join('|')} ... (${parsed.error.issues[0]?.message ?? 'bad params'})`,
    );
  const p = parsed.data;
  const timeout = Math.round((p.timeout ?? DEFAULT_TIMEOUT_MS / 1000) * 1000);
  const out = (t: string) => ok(finishOutput(t, ctx.redact));
  const need = (v: string | undefined, what: string): string => {
    if (v === undefined || v === '') throw new UsageError(`aom browser ${p.op} needs ${what}`);
    return v;
  };
  try {
    switch (p.op) {
      case 'status':
        return out(ctx.status());
      case 'close':
        await ctx.close();
        return out('The browser session is closed; the next command starts a new one.');
      case 'console': {
        const lines = ctx.consoleLines(p.all === true);
        return out(lines.length ? lines.join('\n') : 'No console errors, page errors or failed requests.');
      }
      case 'open': {
        const url = need(p.url, 'a URL');
        const problem = urlProblem(url, ctx.scope);
        if (problem) return fail(problem);
        const page = await ctx.page();
        const res = await page.goto(url.trim(), { waitUntil: 'load', timeout });
        const snap = await page
          .locator('body')
          .ariaSnapshot({ timeout })
          .catch(() => '');
        const head = snap.split('\n').slice(0, 40).join('\n');
        return out(
          [
            `HTTP ${res ? res.status() : 'no response'} ${page.url()}`,
            `Title: ${await page.title()}`,
            ...(head ? ['', head] : []),
          ].join('\n'),
        );
      }
      case 'snapshot': {
        const page = await ctx.page();
        const body = page.locator('body');
        return out(p.asText ? await body.innerText({ timeout }) : await body.ariaSnapshot({ timeout }));
      }
      case 'click': {
        const page = await ctx.page();
        await page.locator(need(p.selector, 'a selector')).click({ timeout });
        return out(`Clicked. Now at ${page.url()}`);
      }
      case 'fill': {
        const page = await ctx.page();
        await page.locator(need(p.selector, 'a selector')).fill(p.value ?? '', { timeout });
        return out('Filled.');
      }
      case 'type': {
        const page = await ctx.page();
        await page
          .locator(need(p.selector, 'a selector'))
          .pressSequentially(p.text ?? p.value ?? '', { timeout });
        return out('Typed.');
      }
      case 'press': {
        const page = await ctx.page();
        await page.keyboard.press(need(p.key, 'a key'));
        return out(`Pressed ${p.key}.`);
      }
      case 'wait': {
        const page = await ctx.page();
        if (p.text) await page.getByText(p.text).first().waitFor({ timeout, state: 'visible' });
        else
          await page
            .locator(need(p.selector, 'a selector or --text'))
            .first()
            .waitFor({ timeout, state: 'visible' });
        return out('Found.');
      }
      case 'screenshot': {
        if (!ctx.e2eDir) return fail('this shift has no E2E scratch folder for screenshots');
        if (ctx.screenshots.taken >= MAX_SCREENSHOTS)
          return fail(`at most ${MAX_SCREENSHOTS} screenshots per shift`);
        const page = await ctx.page();
        const bytes = await page.screenshot({ fullPage: p.fullPage === true, timeout, type: 'png' });
        const w = writeScreenshot(ctx.e2eDir, ctx.tmpRoot, p.name ?? 'page', bytes, (ctx.now ?? Date.now)());
        ctx.screenshots.taken++;
        const lines = [`Saved ${w.path}`];
        if (p.attach !== false && ctx.attach) {
          try {
            lines.push(await ctx.attach(w.path, w.dir));
          } catch (err) {
            lines.push(`Not attached to the card: ${msg(err)}`);
          }
        }
        return out(lines.join('\n'));
      }
    }
  } catch (err) {
    if (err instanceof UsageError) return fail(err.message);
    return fail(
      finishOutput(`${p.op} failed: ${msg(err)}. Reachable: ${describeScope(ctx.scope)}`, ctx.redact),
    );
  }
}

class UsageError extends Error {}
