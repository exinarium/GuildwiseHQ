import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { AppApiClient, type Fetch } from '../../apps/desktop/src/core/app-api-client.ts';
import { Controller, type ControllerState } from '../../apps/desktop/src/core/controller.ts';
import { type Command, elevate } from '../../apps/desktop/src/core/elevate.ts';
import { installCommand, installerUrl } from '../../apps/desktop/src/core/installer.ts';
import type { ServiceState } from '../../apps/desktop/src/core/service.ts';
import { trayModel } from '../../apps/desktop/src/core/tray-model.ts';
import { startAppApi } from '../../apps/runner/src/app-api/server.ts';
import {
  type AppChecks,
  type FixResult,
  type PreflightCheck,
  resolveFixes,
} from '../../packages/shared/src/index.ts';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { BASE_URL, E2E_DIR, paths, ROOT } from '../support/env.ts';
import { pairRunner, startRunner } from '../support/runner.ts';

// The Guildwise desktop app (apps/desktop): its built window (dist/renderer) in a real browser, driven by the app's own
// controller, its own app API client and the runner's own app API server, with A2's checks from a real
// `aom-runner doctor --json`. Only the operating system is played here: the system prompt (pkexec exit 126 = cancelled)
// and the service manager, because a test may not ask for administrator rights. The installer the app fetches is the
// server's real `/install/app/linux.sh`; pairing runs the real runner CLI with a real code, and the web page shows it.
test.describe.configure({ mode: 'serial' });

const DESKTOP = {
  email: 'desktop-app@e2e.test',
  name: 'E2E Desktop App',
  password: 'desktop-app-password-12345',
};
const RENDERER = join(ROOT, 'apps/desktop/dist/renderer');
const ADMIN_TOOL = '/usr/local/lib/guildwise/guildwise-admin';
const HOME = paths.runnerHome('desktop-app');
const WORK = join(E2E_DIR, 'desktop-app');
const PORT = 47788;
const TOKEN = randomBytes(32).toString('base64url');
const COMPUTER = 'E2E Desktop App Box';
const YT_DLP_FAILED = 'yt-dlp could not be downloaded: the network did not answer.';

let page: Page;
let api: APIRequestContext;
let rendererServer: Server;
let appApi: Server | undefined;
let controller: Controller;

// ---- the computer as the app sees it ----
let service: ServiceState = { state: 'not-installed' };
let installed = false;
/** A2 records the runner would report as not ok until their fix runs (applied over the real doctor report). */
const broken = new Map<string, Pick<PreflightCheck, 'state' | 'detail' | 'fixId'>>();
let ytDlpFails = true;
let pairedName: string | null = null;
let allOk = false;
/** Every process the app asked the system to run with administrator rights (one entry = one system prompt). */
const prompts: string[][] = [];
/** What the next system prompt answers: `cancel` = the person pressed No / Cancel (pkexec exits 126). */
let promptAnswer: 'approve' | 'cancel' = 'approve';
const adminRan: string[] = [];
const runnerRan: string[] = [];
let installerScript = '';

function realDoctor(): PreflightCheck[] {
  const r = spawnSync('node', [paths.runnerBin, 'doctor', '--json', '--data-dir', HOME], {
    env: {
      ...process.env,
      AOM_RUNNER_MOCK: '1',
      AOM_RUNNER_HOME: HOME,
      AOM_RUNNER_POLICY_DIR: `${HOME}-policy`,
    },
    encoding: 'utf8',
  });
  return (JSON.parse(r.stdout) as { checks: PreflightCheck[] }).checks;
}

/** Lines of the real doctor that depend on how this host is set up, not on the app under test: shown as ok. */
const HOST_ONLY = new Set(['merge-check', 'pnpm']);

function report(): AppChecks['report'] {
  const checks = realDoctor().map((c) => {
    if (allOk || HOST_ONLY.has(c.id)) return { ...c, state: 'ok' as const };
    const b = broken.get(c.id);
    return b ? { ...c, ...b } : c;
  });
  return { version: 1, checks } as AppChecks['report'];
}

/** pkexec as the app calls it: exit 126 when the person cancels, otherwise the command's own result. */
async function systemSpawn(
  cmd: Command,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  expect(cmd.file).toBe('pkexec');
  prompts.push([cmd.file, ...cmd.args]);
  if (promptAnswer === 'cancel')
    return {
      exitCode: 126,
      stdout: '',
      stderr: 'Error executing command as another user: Request dismissed',
    };
  const [file, ...args] = cmd.args;
  if (file === '/bin/bash') {
    // the installer in app mode: it reports its steps to the progress file, then the service runs with the app link
    const progress = join(WORK, `${args[args.indexOf('--progress-file') + 1]}.jsonl`);
    for (const [step, status] of [
      ['system', 'ok'],
      ['user', 'ok'],
      ['sandbox', 'running'],
    ])
      writeFileSync(progress, `${JSON.stringify({ step, status, detail: '' })}\n`, { flag: 'a' });
    await new Promise((r) => setTimeout(r, 3000));
    installed = true;
    service = { state: 'running' };
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  expect(file).toBe(ADMIN_TOOL);
  const [verb, ...rest] = args;
  if (verb === 'fix') {
    const ids = rest.filter((a) => !a.startsWith('--'));
    const lines = ids.map((id) => {
      adminRan.push(id);
      for (const [check, b] of broken) if (b.fixId === id) broken.delete(check);
      return JSON.stringify({ id, ok: true, detail: 'Done.' });
    });
    return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
  }
  if (verb === 'service') {
    service = { state: rest[0] === 'stop' ? 'stopped' : 'running' };
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  return { exitCode: 64, stdout: '', stderr: `unexpected ${verb}` };
}

const nodeFetch: Fetch = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, json: () => res.json() };
};

/** The window: the built renderer over http, with the preload bridge (window.guildwise) wired to the controller. */
async function openWindow(browserPage: Page): Promise<void> {
  await browserPage.exposeFunction('__gwCall', async (name: string, a?: string, b?: string | null) => {
    if (name === 'getState') return { state: controller.get(), os: 'linux', defaultServer: BASE_URL };
    if (name === 'fix') return controller.fix(a as string);
    if (name === 'runner') return controller.service(a as 'start' | 'stop' | 'restart');
    if (name === 'install') return controller.install(a as string, b ?? undefined);
    if (name === 'pair') return controller.pair(a as string, b as string);
  });
  await browserPage.addInitScript(() => {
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
        fix: (s: string) => call('fix', s),
        runner: (v: string) => call('runner', v),
        install: (s: string, c?: string) => call('install', s, c ?? null),
        pair: (s: string, c: string) => call('pair', s, c),
        refresh: () => call('refresh'),
      },
    });
  });
  let chain = Promise.resolve();
  controller.subscribe((s: ControllerState) => {
    chain = chain
      .then(() =>
        browserPage.evaluate(
          (state) => (window as unknown as { __gwPush(s: unknown): void }).__gwPush(state),
          s,
        ),
      )
      .catch(() => undefined);
  });
  await browserPage.goto(`http://127.0.0.1:${(rendererServer.address() as AddressInfo).port}/index.html`);
}

const step = (title: string | RegExp) =>
  page.locator('li.step').filter({ has: page.locator('.title', { hasText: title }) });
const line = (title: string) =>
  page.locator('li.line').filter({ has: page.locator('.title', { hasText: title }) });

test.beforeAll(async ({ browser }) => {
  test.skip(
    !existsSync(join(RENDERER, 'index.html')),
    'apps/desktop is not built (pnpm -C apps/desktop build)',
  );
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  mkdirSync(HOME, { recursive: true });
  // the account is made with the server's own CLI (the context argument is not used)
  await inviteAndAccept(undefined as unknown as APIRequestContext, DESKTOP);
  api = await apiAs(DESKTOP.email, DESKTOP.password);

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

  // the runner's own app API, as `guildwise-admin app-link` starts it
  appApi = await startAppApi({
    port: PORT,
    tokenSha256: createHash('sha256').update(TOKEN).digest('hex'),
    status: () => ({
      version: '0.0.0-e2e',
      instance: null,
      runnerUser: 'guildwise-runner',
      paired: !!pairedName,
      computerName: COMPUTER,
      organizations: pairedName ? [{ name: new URL(BASE_URL).host, connected: true }] : [],
    }),
    checks: async () => {
      const r = report();
      return { report: r, fixes: resolveFixes(r.checks, 'linux') };
    },
    fix: async (ids) =>
      ids.map((id): FixResult => {
        runnerRan.push(id);
        if (id === 'install-yt-dlp' && ytDlpFails) return { id, ok: false, detail: YT_DLP_FAILED };
        for (const [check, b] of broken) if (b.fixId === id) broken.delete(check);
        return { id, ok: true, detail: 'Done.' };
      }),
    pair: async (req) => {
      const out = pairRunner(req.server, req.code, COMPUTER, HOME);
      startRunner({}, HOME);
      pairedName = COMPUTER;
      return { ok: /pair/i.test(out), detail: '' };
    },
  });

  controller = new Controller({
    os: 'linux',
    adminTool: ADMIN_TOOL,
    elevate: (cmd, prompt) => elevate('linux', systemSpawn, cmd, prompt),
    readService: async () => service,
    api: () =>
      installed
        ? new AppApiClient({ version: 1, port: PORT, token: TOKEN, instance: null }, nodeFetch)
        : null,
    prepareInstall: async ({ server, pairingCode }) => {
      const res = await fetch(installerUrl(server, 'linux'));
      expect(res.status).toBe(200);
      installerScript = await res.text();
      const script = join(WORK, 'install.sh');
      writeFileSync(script, installerScript, { mode: 0o600 });
      const progress = 'e2eprogress0000000000001';
      return {
        command: installCommand('linux', { script, forUser: 'person', progress, server, pairingCode }),
        progress,
      };
    },
    readProgress: async (name) => {
      const f = join(WORK, `${name}.jsonl`);
      return existsSync(f) ? readFileSync(f, 'utf8') : '';
    },
    progressEveryMs: 200,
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
  rmSync(WORK, { recursive: true, force: true });
});

test('the app-mode installer is served without sign-in and holds no code, token or other secret', async () => {
  for (const [file, first] of [
    ['linux.sh', '#!/usr/bin/env bash'],
    ['macos.sh', '#!/usr/bin/env bash'],
    ['windows.ps1', ''],
  ] as const) {
    const res = await fetch(`${BASE_URL}/install/app/${file}`);
    expect(res.status, file).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    if (first) expect(text.startsWith(first)).toBe(true);
    expect(text).not.toMatch(/aomr_|aom_session/);
    if (file !== 'windows.ps1') {
      expect(text).toContain("PAIRING_CODE=''");
      expect(text).toContain(`SERVER_URL='${BASE_URL}'`);
      const saved = join(WORK, file);
      writeFileSync(saved, text);
      const syntax = spawnSync('bash', ['-n', saved], { encoding: 'utf8' });
      expect(syntax.status, syntax.stderr).toBe(0);
    } else {
      expect(text).toContain(`${BASE_URL}/install/app/linux.sh`);
    }
  }
  expect((await fetch(`${BASE_URL}/install/app/other.sh`)).status).toBe(404);
});

test('not installed: the six drawn lines wait, with the code fields and "Set up this computer"', async () => {
  await expect(page.getByRole('heading', { name: 'Guildwise setup' })).toBeVisible();
  const titles = [
    'Check this computer',
    'Install the tools and the separate account that keep your team apart',
    "Build your team's private space",
    'Choose how careful to be',
    'Create your approval passkey',
    'Connect to your organization',
  ];
  await expect(page.locator('li.step .title')).toHaveText(titles);
  // fr-04/fr-11: the drawn sentence under each waiting step (Linux words); the first step draws the computer's
  // figures, which are not known before the runner answers
  const sentences = [
    'Not checked yet.',
    'Your team cannot see your documents or your own account.',
    'A locked room on this computer for code and tools.',
    'One choice now. You can change the details later.',
    'Your passkey signs your approvals.',
    'Signed, outgoing connection. No ports opened on this computer.',
  ];
  for (const [i, t] of titles.entries()) {
    await expect(step(t).getByRole('img')).toHaveAttribute('aria-label', 'not checked yet');
    await expect(step(t)).toContainText(sentences[i] as string);
  }
  await expect(page.getByLabel('Server address')).toHaveValue(BASE_URL);
  await expect(page.getByLabel('Pairing code')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Set up this computer' })).toBeVisible();
  // the tray item says so (the window shows the set-up button instead of the runner bar)
  expect(trayModel(service).items.map((i) => i.label)).toEqual([
    'Guildwise is not set up yet.',
    'Open',
    'Start',
    '',
    'Quit',
  ]);
  await page.screenshot({ path: join(paths.vaults, 'desktop-app-not-installed.png'), fullPage: true });
});

test('cancelling the system prompt of the install shows the refused state with a retry; nothing ran', async () => {
  promptAnswer = 'cancel';
  await page.getByRole('button', { name: 'Set up this computer' }).click();
  const callout = page.getByRole('alert');
  await expect(callout).toContainText('Administrator rights were not given.');
  await expect(callout).toContainText('Nothing that needed them was changed.');
  await expect(page.getByRole('button', { name: 'Try again as administrator' })).toBeVisible();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]?.slice(0, 4)).toEqual(['pkexec', '/bin/bash', join(WORK, 'install.sh'), '--app']);
  expect(installed).toBe(false);
  // the app fetched the server's own app-mode installer
  expect(installerScript.startsWith('#!/usr/bin/env bash')).toBe(true);
  expect(installerScript).toContain("PAIRING_CODE=''");
});

test('approving installs the runner behind one prompt; the lines move, then A2 checks load with Fix buttons', async () => {
  // what the runner would report on this computer after the install (applied over the real doctor report)
  broken.set('sandbox', {
    state: 'failed',
    detail: 'bubblewrap cannot make a user namespace (AppArmor restricts it)',
    fixId: 'userns-bwrap',
  });
  broken.set('docker-daemon', {
    state: 'failed',
    detail: 'the rootless Docker daemon is not set up',
    fixId: 'set-up-docker',
  });
  broken.set('pdf-renderer', { state: 'failed', detail: 'not installed', fixId: 'install-pdf-renderer' });
  broken.set('yt-dlp', { state: 'failed', detail: 'not installed', fixId: 'install-yt-dlp' });
  promptAnswer = 'approve';
  await page.getByRole('button', { name: 'Try again as administrator' }).click();
  // the lines move as the installer reports (running spinner on the private space, the first lines ok)
  await expect(step('Check this computer').getByRole('img')).toHaveAttribute('aria-label', 'ok');
  await expect(step("Build your team's private space").getByRole('img')).toHaveAttribute(
    'aria-label',
    'running',
  );
  await page.screenshot({ path: join(paths.vaults, 'desktop-app-installing.png'), fullPage: true });
  expect(prompts).toHaveLength(2);

  // installed and running: the runner's A2 records, from the real doctor, under the six steps and "More checks"
  await expect(page.locator('footer.runner')).toContainText('Guildwise is running');
  await expect(page.getByRole('button', { name: 'Fix all' })).toBeVisible();
  const doctorIds = realDoctor().map((c) => c.id);
  expect(doctorIds).toEqual(
    expect.arrayContaining(['node', 'git', 'sandbox', 'docker-daemon', 'approval-passkey']),
  );
  // every record is shown once (the same checks as `guildwise-runner doctor` and the terminal installer)
  expect(await page.locator('li.line').count()).toBe(doctorIds.length);
  await expect(page.getByText('More checks')).toBeVisible();

  // Fix only on a failing line whose fix is available here; a manual fix (passkey) shows none
  const fixable = page
    .locator('li.line')
    .filter({ has: page.getByRole('button', { name: 'Fix', exact: true }) });
  await expect(fixable).toHaveCount(4);
  await expect(line('Approval passkey').getByRole('button')).toHaveCount(0);
  await expect(line('Approval passkey').getByRole('img')).toHaveAttribute('aria-label', 'needs you');
  await page.screenshot({ path: join(paths.vaults, 'desktop-app-checks.png'), fullPage: true });
});

test('Fix all, prompt cancelled: exactly one prompt, no admin fix ran, runner fixes ran; failed fix shows its reason', async () => {
  promptAnswer = 'cancel';
  const before = prompts.length;
  await page.getByRole('button', { name: 'Fix all' }).click();
  await expect(page.getByRole('button', { name: 'Try again as administrator' })).toHaveCount(2);
  expect(prompts.length - before).toBe(1);
  expect(prompts.at(-1)).toEqual(['pkexec', ADMIN_TOOL, 'fix', 'userns-bwrap', 'set-up-docker', '--json']);
  expect(adminRan).toEqual([]);
  expect(runnerRan).toEqual(expect.arrayContaining(['install-pdf-renderer', 'install-yt-dlp']));
  for (const c of ['sandbox', 'docker-daemon']) expect(broken.has(c)).toBe(true);
  await expect(
    page.getByRole('alert').filter({ hasText: 'Administrator rights were not given.' }),
  ).toHaveCount(2);
  // the runner fix that failed: failed state with the fix's own reason and "Try again"
  await expect(page.getByRole('alert').filter({ hasText: YT_DLP_FAILED })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(1);
  // the runner fix that worked was checked again by the runner and is ok now
  await expect(line('PDF renderer').getByRole('img')).toHaveAttribute('aria-label', 'ok');
  await page.screenshot({ path: join(paths.vaults, 'desktop-app-refused.png'), fullPage: true });
});

test('Fix all, prompt approved: ONE prompt runs both admin fixes, the lines are checked again and pass', async () => {
  promptAnswer = 'approve';
  const before = prompts.length;
  await page.getByRole('button', { name: 'Fix all' }).click();
  await expect(page.getByRole('button', { name: 'Try again as administrator' })).toHaveCount(0);
  expect(prompts.length - before).toBe(1);
  expect(adminRan).toEqual(['userns-bwrap', 'set-up-docker']);
  await expect(
    page.getByRole('alert').filter({ hasText: 'Administrator rights were not given.' }),
  ).toHaveCount(0);
  await expect(step("Build your team's private space").getByRole('img')).toHaveAttribute('aria-label', 'ok');
  // yt-dlp failed again (no network): still its own reason
  await expect(page.getByRole('alert').filter({ hasText: YT_DLP_FAILED })).toHaveCount(1);

  // Fix on one line that needs no rights: no prompt, re-checked, ok
  ytDlpFails = false;
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: YT_DLP_FAILED })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Fix', exact: true })).toHaveCount(0);
  expect(prompts.length - before).toBe(1);
});

test('the runner: running, Stop, Start, Restart (one prompt each), a refused Stop, failed at start-up; the tray follows', async () => {
  const bar = page.locator('footer.runner');
  await expect(bar).toContainText('Guildwise is running');
  expect(trayModel(service).items.map((i) => i.label)).toEqual([
    'Guildwise is running',
    'Open',
    'Stop',
    '',
    'Quit',
  ]);

  let before = prompts.length;
  await bar.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(bar).toContainText('Guildwise is stopped');
  await expect(bar.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
  expect(prompts.length - before).toBe(1);
  expect(prompts.at(-1)).toEqual(['pkexec', ADMIN_TOOL, 'service', 'stop']);
  expect(trayModel(service).items.map((i) => i.label)).toEqual([
    'Guildwise is stopped',
    'Open',
    'Start',
    '',
    'Quit',
  ]);

  before = prompts.length;
  await bar.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(bar).toContainText('Guildwise is running');
  await bar.getByRole('button', { name: 'Restart' }).click();
  await expect(bar).toContainText('Guildwise is running');
  expect(prompts.slice(before)).toEqual([
    ['pkexec', ADMIN_TOOL, 'service', 'start'],
    ['pkexec', ADMIN_TOOL, 'service', 'restart'],
  ]);

  promptAnswer = 'cancel';
  await bar.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('alert').first()).toContainText('Administrator rights were not given.');
  await expect(bar).toContainText('Guildwise is running');
  promptAnswer = 'approve';

  service = { state: 'failed', startupRefused: true } as ServiceState;
  await controller.refresh();
  await expect(bar).toContainText('Guildwise could not start.');
  await expect(bar).toContainText(
    'It stopped itself at start-up because a check failed. Open the list below.',
  );
  expect(trayModel(service).items.map((i) => i.label)).toEqual([
    'Guildwise could not start.',
    'Open',
    'Start',
    '',
    'Quit',
  ]);
  await bar.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(bar).toContainText('Guildwise is running');
});

test('pairing with the 6-character code in the app; the web page then shows the workstation connected', async () => {
  const res = await api.post('/api/workstations/pairing-codes');
  expect(res.status(), await res.text()).toBe(201);
  const { code } = (await res.json()) as { code: string };
  await expect(page.getByRole('button', { name: 'Connect' })).toBeVisible();
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('button', { name: 'Connect' })).toHaveCount(0);
  await expect(step(`Connect to ${new URL(BASE_URL).host}`)).toBeVisible();

  const web = await (
    await page
      .context()
      .browser()
      ?.newContext({ storageState: await api.storageState() })
  )?.newPage();
  if (!web) throw new Error('no browser');
  await web.goto(`${BASE_URL}/workstations`);
  const card = web.getByTestId(`workstation-${COMPUTER}`);
  await expect(card.getByTestId('connection-dot')).toHaveAttribute('data-connected', 'true');
  await expect(card.getByText('Connected')).toBeVisible();
  await web.close();
});

test('the app API refuses a web page (Origin), a wrong token and another Host name', async () => {
  const url = `http://127.0.0.1:${PORT}/app/v1/status`;
  const ok = { authorization: `Bearer ${TOKEN}` };
  expect((await fetch(url, { headers: ok })).status).toBe(200);
  expect((await fetch(url, { headers: { ...ok, origin: 'https://evil.example' } })).status).toBe(403);
  expect((await fetch(url, { headers: { authorization: `Bearer ${'x'.repeat(43)}` } })).status).toBe(401);
  expect((await fetch(url)).status).toBe(401);
  // another Host name (a DNS-rebinding page): asked without blocking this process, which serves the API
  const viaLocalhost = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: PORT, path: '/app/v1/status', headers: { host: 'localhost', ...ok } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
  expect(viaLocalhost).toBe(421);
});

test('the help page has the desktop app section', async () => {
  const help = await (
    await page
      .context()
      .browser()
      ?.newContext({ storageState: await api.storageState() })
  )?.newPage();
  if (!help) throw new Error('no browser');
  await help.goto(`${BASE_URL}/help/workstations-and-installer`);
  await expect(help.getByRole('heading', { name: 'The Guildwise app', exact: true })).toBeVisible();
  for (const words of ['Fix all', 'Try again as administrator', 'Set up this computer', 'Pairing code'])
    await expect(help.getByText(words).first()).toBeVisible();
  await help.close();
});

// The last test, so a miss here skips nothing else: both drawn states are checked (soft) and reported together.
test('fr-08 and fr-04/fr-11: the connected screen once every line passes; the drawn sentence under each step', async () => {
  // fr-08: every record the runner reports passes (the person did the manual steps)
  allOk = true;
  await controller.refresh();
  const titles = await page
    .locator('li.step')
    .evaluateAll((els) =>
      els.map(
        (e) =>
          `${e.querySelector('.title')?.textContent}=${e.querySelector('[role=img]')?.getAttribute('aria-label')}`,
      ),
    );
  await page.screenshot({ path: join(paths.vaults, 'desktop-app-all-ok.png'), fullPage: true });
  await expect
    .soft(page.getByRole('heading', { name: `${COMPUTER} is connected` }), `steps: ${titles.join('; ')}`)
    .toBeVisible({ timeout: 5000 });
  await expect
    .soft(page.getByText('Six checks passed. The app sits in your system tray and keeps itself up to date.'))
    .toBeVisible({ timeout: 1000 });
  // paired in the test above, so the organization is online; the runner bar stays under the screen
  await expect.soft(page.getByText('Online', { exact: true })).toBeVisible({ timeout: 1000 });
  await expect.soft(page.locator('footer.runner')).toContainText('Guildwise is running');

  // back to a computer without the runner: the six lines wait, as on the boards
  installed = false;
  service = { state: 'not-installed' };
  await controller.refresh();
  await expect(page.getByRole('heading', { name: 'Guildwise setup' })).toBeVisible();
  await page.screenshot({ path: join(paths.vaults, 'desktop-app-waiting-lines.png'), fullPage: true });
  const missing: string[] = [];
  for (const [t, sentence] of [
    [
      'Install the tools and the separate account that keep your team apart',
      'Your team cannot see your documents or your own account.',
    ],
    ["Build your team's private space", 'A locked room on this computer for code and tools.'],
    ['Choose how careful to be', 'One choice now. You can change the details later.'],
    [/^Connect to /, 'Signed, outgoing connection. No ports opened on this computer.'],
  ] as const)
    if (!((await step(t).textContent({ timeout: 5000 })) ?? '').includes(sentence))
      missing.push(`${t}: "${sentence}"`);
  expect.soft(missing, 'drawn sentences missing under the step titles').toEqual([]);
});
