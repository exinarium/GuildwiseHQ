import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { AppApiClient, type Fetch } from '../../apps/desktop/src/core/app-api-client.ts';
import { Controller, type ControllerState } from '../../apps/desktop/src/core/controller.ts';
import { startAppApi } from '../../apps/runner/src/app-api/server.ts';
import { DEFAULT_POLICY } from '../../apps/runner/src/policy/schema.ts';
import type { SafetyInputs } from '../../apps/runner/src/setup/safety-apply.ts';
import { presetPreview, safetyRows } from '../../apps/runner/src/setup/safety-rows.ts';
import { type AppChecks, type PreflightCheck, resolveFixes } from '../../packages/shared/src/index.ts';
import { BASE_URL, paths, ROOT } from '../support/env.ts';

// fr-06 "Connect this computer: one safety choice" in the desktop app: its built window (dist/renderer) in a real browser,
// driven by the app's own controller and app API client against the runner's own app API server. The runner's side of
// the safety routes is played here (what it reports, how it answers the click), with the twelve rows and the preview made
// by the runner's own code (setup/safety-rows.ts) for a computer without a profile. Writing and sealing the policy and the
// root-owned first-choice ticket are the runner's and are covered by its golden and first-choice unit tests (they write
// local approval settings, which a test run inside an agent session may not do).
test.describe.configure({ mode: 'serial' });

const RENDERER = join(ROOT, 'apps/desktop/dist/renderer');
const HOME = paths.runnerHome('desktop-safety');
const PORT = 47791;
const TOKEN = randomBytes(32).toString('base64url');
const COMPUTER = 'E2E Safety Box';

const TWELVE = [
  'How much DevOps may do without asking',
  'DevOps helpers that may work outside the safety box',
  'When the website asks a DevOps helper for something',
  'Docker, for apps your agents build and test',
  'Publishing your apps',
  'Install scripts that come with your code projects',
  'Video transcripts (yt-dlp)',
  'DevOps helpers may install the tools projects need',
  'DevOps may download the tools projects need (checksum-checked)',
  'Tidy the code folders every day',
  'The most DevOps may get from a click (Docker, internet for test containers)',
  'Browser for end-to-end tests',
];

// ---- the runner as the app sees it ----
let paired = false;
let choiceOpen = true;
let preset: 'balanced' | 'strict' = 'strict';
/** Every body the app posted to /app/v1/safety/choose, exactly as sent. */
const posted: unknown[] = [];
/** How the runner answers the next clicks (in order); a delay keeps the save in flight. */
const answers: Array<{ status: number; body: Record<string, unknown>; delayMs?: number }> = [];

const inputs: SafetyInputs = {
  pairingDirs: [],
  home: HOME,
  runnerRoot: HOME,
  policyFile: join(`${HOME}-policy`, 'policy.json'),
  platform: 'linux',
};

function okReport(): AppChecks['report'] {
  const r = spawnSync('node', [paths.runnerBin, 'doctor', '--json', '--data-dir', HOME], {
    env: {
      ...process.env,
      AOM_RUNNER_MOCK: '1',
      AOM_RUNNER_HOME: HOME,
      AOM_RUNNER_POLICY_DIR: `${HOME}-policy`,
    },
    encoding: 'utf8',
  });
  // The two server lines stay as the doctor reports them (waiting: this runner is not connected), so the
  // "Connect to your organization" step is still open and the window keeps its checklist instead of the connected screen.
  const SERVER_LINES = ['server-connection', 'server-health'];
  const checks = (JSON.parse(r.stdout) as { checks: PreflightCheck[] }).checks.map((c) =>
    SERVER_LINES.includes(c.id) ? c : { ...c, state: 'ok' as const },
  );
  return { version: 1, checks } as AppChecks['report'];
}

let page: Page;
let rendererServer: Server;
let appApi: Server | undefined;
let controller: Controller;
let report: AppChecks['report'];

const nodeFetch: Fetch = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, json: () => res.json() };
};

/** The window: the built renderer over http, with the preload bridge (window.guildwise) wired to the controller. */
async function openWindow(p: Page): Promise<void> {
  await p.exposeFunction('__gwCall', async (name: string, a?: string) => {
    if (name === 'getState') return { state: controller.get(), os: 'linux', defaultServer: BASE_URL };
    if (name === 'safety') return controller.chooseSafety(a as 'balanced' | 'strict');
    if (name === 'refresh') return controller.refresh();
  });
  await p.addInitScript(() => {
    const listeners: Array<(s: unknown) => void> = [];
    const call = (window as unknown as { __gwCall: (...a: unknown[]) => Promise<unknown> }).__gwCall;
    Object.assign(window, {
      __gwPush: (s: unknown) => {
        for (const fn of listeners) fn(s);
      },
      guildwise: {
        getState: () => call('getState'),
        subscribe: (fn: (s: unknown) => void) => {
          listeners.push(fn);
          return () => undefined;
        },
        fix: async () => undefined,
        runner: async () => undefined,
        install: async () => undefined,
        pair: async () => undefined,
        refresh: () => call('refresh'),
        safety: (preset: string) => call('safety', preset),
      },
    });
  });
  let chain = Promise.resolve();
  controller.subscribe((s: ControllerState) => {
    chain = chain
      .then(() =>
        p.evaluate((state) => (window as unknown as { __gwPush(s: unknown): void }).__gwPush(state), s),
      )
      .catch(() => undefined);
  });
  await p.goto(`http://127.0.0.1:${(rendererServer.address() as AddressInfo).port}/index.html`);
}

const safetyStep = () =>
  page.locator('li.step').filter({ has: page.locator('.title', { hasText: 'Choose how careful to be' }) });
const choice = () => page.getByTestId('safety-choice');
const balanced = () => choice().getByRole('button', { name: /^Balanced/ });
const strict = () => choice().getByRole('button', { name: /^Strict/ });
const cont = () => choice().getByRole('button', { name: 'Continue', exact: true });

test.beforeAll(async ({ browser }) => {
  test.skip(
    !existsSync(join(RENDERER, 'index.html')),
    'apps/desktop is not built (pnpm -C apps/desktop build)',
  );
  mkdirSync(HOME, { recursive: true });
  report = okReport();
  rendererServer = createServer((req, res) => {
    const file = normalize(join(RENDERER, (req.url ?? '/').split('?')[0] ?? '/'));
    if (!file.startsWith(RENDERER) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const type =
      {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.svg': 'image/svg+xml',
        '.woff2': 'font/woff2',
      }[extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type }).end(readFileSync(file));
  });
  await new Promise<void>((r) => rendererServer.listen(0, '127.0.0.1', r));

  appApi = await startAppApi({
    port: PORT,
    tokenSha256: createHash('sha256').update(TOKEN).digest('hex'),
    status: () => ({
      version: '0.0.0-e2e',
      instance: null,
      runnerUser: 'guildwise-runner',
      paired,
      computerName: COMPUTER,
      organizations: paired ? [{ name: new URL(BASE_URL).host, connected: true }] : [],
    }),
    checks: async () => ({ report, fixes: resolveFixes(report.checks, 'linux') }),
    fix: async () => [],
    pair: async () => ({ ok: false, detail: '' }),
    // the runner's view: rows and preview by its own code; preview only while the choice is open and paired
    safety: () => ({
      choiceOpen,
      paired,
      preset,
      rows: safetyRows(DEFAULT_POLICY, inputs),
      ...(choiceOpen && paired ? { preview: presetPreview(DEFAULT_POLICY, inputs) } : {}),
      canChange: 'terminal',
    }),
    safetyChoose: async (body) => {
      posted.push(body);
      const a = answers.shift() ?? { status: 500, body: { reason: 'write_failed', detail: 'no answer set' } };
      if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
      if (a.status === 200) {
        choiceOpen = false;
        preset = (body as { preset: 'balanced' | 'strict' }).preset;
      }
      return { status: a.status, body: a.body };
    },
  });

  controller = new Controller({
    os: 'linux',
    adminTool: '/usr/local/lib/guildwise/guildwise-admin',
    elevate: async () => {
      throw new Error('no system prompt in this spec');
    },
    readService: async () => ({ state: 'running' }),
    api: () => new AppApiClient({ version: 1, port: PORT, token: TOKEN, instance: null }, nodeFetch),
    prepareInstall: async () => {
      throw new Error('nothing is installed in this spec');
    },
    readProgress: async () => '',
  });
  await controller.refresh();
  page = await (await browser.newContext({ viewport: { width: 460, height: 900 } })).newPage();
  await openWindow(page);
});

test.afterAll(async () => {
  appApi?.closeAllConnections();
  rendererServer?.closeAllConnections();
  await new Promise((r) => (appApi ? appApi.close(r) : r(undefined)));
  await new Promise((r) => (rendererServer ? rendererServer.close(r) : r(undefined)));
});

test('before the computer is paired the safety line waits and offers no choice', async () => {
  await expect(safetyStep()).toBeVisible();
  await expect(safetyStep()).toContainText('Waiting for this computer to connect.');
  await expect(choice()).toHaveCount(0);
});

test('fr-06 once paired: Balanced and Strict with the drawn words, neither pressed, nothing focused, Continue disabled', async () => {
  paired = true;
  await controller.refresh();
  await expect(choice()).toBeVisible();
  await expect(safetyStep()).toContainText('One choice now. You can change the details later.');
  await expect(balanced()).toContainText('Balanced');
  await expect(balanced()).toContainText('Most people choose this');
  await expect(balanced()).toContainText(
    'Your team may install tools from a trusted list and run tests in containers. Anything that reaches outside its private space asks you first.',
  );
  await expect(strict()).toContainText(
    'Every tool install and every network destination asks you first. Slower, with more approvals.',
  );
  await expect(choice().getByRole('button', { name: /^(Balanced|Strict)/ })).toHaveCount(2);
  await expect(balanced()).toHaveAttribute('aria-pressed', 'false');
  await expect(strict()).toHaveAttribute('aria-pressed', 'false');
  await expect(cont()).toBeDisabled();
  // no keyboard default: nothing in the choice has the focus, and Enter sends nothing
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('aria-pressed') ?? null);
  expect(focused, 'a preset has the focus when the screen opens').toBeNull();
  await page.keyboard.press('Enter');
  await expect(cont()).toBeDisabled();
  await expect(balanced()).toHaveAttribute('aria-pressed', 'false');
  expect(posted).toEqual([]);
  // no typed sentence: the safety step has no text field, and the window never asks for the old sentence
  await expect(safetyStep().locator('input, textarea')).toHaveCount(0);
  await expect(page.getByText(/I accept the Standard profile/i)).toHaveCount(0);
});

test('"See the 12 settings behind this choice" shows the twelve rows for both presets and changes nothing', async () => {
  await choice().getByRole('button', { name: 'See the 12 settings behind this choice' }).click();
  const d = page.getByRole('dialog', { name: 'What “Balanced” and “Strict” set' });
  await expect(d).toBeVisible();
  const rows = d.locator('tbody th[scope="row"]');
  await expect(rows).toHaveCount(12);
  await expect(rows).toHaveText(TWELVE);
  await expect(d.locator('tbody tr').first().locator('td').nth(0)).toHaveText('Balanced');
  await expect(d.locator('tbody tr').first().locator('td').nth(1)).toHaveText('Strict');
  await expect(d).toContainText('Columns: setting, Balanced, Strict. All twelve are in Settings, Computers.');
  await d.getByRole('button', { name: 'Close' }).click();
  await expect(d).toHaveCount(0);
  await expect(balanced()).toHaveAttribute('aria-pressed', 'false');
  await expect(strict()).toHaveAttribute('aria-pressed', 'false');
  await expect(cont()).toBeDisabled();
  expect(posted).toEqual([]);
});

test('a reload of the window starts with nothing selected again', async () => {
  await strict().click();
  await expect(strict()).toHaveAttribute('aria-pressed', 'true');
  await expect(cont()).toBeEnabled();
  await page.reload();
  await expect(choice()).toBeVisible();
  await expect(balanced()).toHaveAttribute('aria-pressed', 'false');
  await expect(strict()).toHaveAttribute('aria-pressed', 'false');
  await expect(cont()).toBeDisabled();
  expect(posted).toEqual([]);
});

test('one explicit click: Continue sends only the clicked preset; the runner fails to save, the drawn failed words show and nothing is chosen', async () => {
  await strict().click();
  await balanced().click();
  await expect(balanced()).toHaveAttribute('aria-pressed', 'true');
  await expect(strict()).toHaveAttribute('aria-pressed', 'false');
  answers.push({ status: 500, body: { reason: 'write_failed', detail: 'The disk is full.' } });
  await cont().click();
  await expect(safetyStep()).toContainText('Your choice was not saved.');
  await expect(safetyStep()).toContainText('Nothing changed on this computer. The disk is full.');
  expect(posted).toEqual([{ preset: 'balanced' }]);
  expect(choiceOpen).toBe(true);
  await expect(choice()).toBeVisible();
});

test('the second try saves: the waiting words while the runner writes, then the line reads Balanced and the choice is gone; a refresh does not reopen it', async () => {
  answers.push({ status: 200, body: { preset: 'balanced', rows: [] }, delayMs: 2000 });
  if ((await balanced().getAttribute('aria-pressed')) !== 'true') await balanced().click();
  await cont().click();
  await expect(safetyStep()).toContainText('Saving your choice on this computer.');
  await expect(balanced()).toBeDisabled();
  await expect(cont()).toBeDisabled();
  await expect(choice()).toHaveCount(0, { timeout: 15_000 });
  await expect(safetyStep()).toContainText('Balanced');
  expect(posted).toEqual([{ preset: 'balanced' }, { preset: 'balanced' }]);
  // the runner now reports the choice closed: a refresh or a reopened window shows the preset, never the choice again
  await controller.refresh();
  await page.reload();
  await expect(safetyStep()).toContainText('Balanced');
  await expect(choice()).toHaveCount(0);
  expect(posted).toHaveLength(2);
});
