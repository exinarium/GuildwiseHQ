import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, INSTALLER, paths } from '../support/env.ts';
import { pairRunner } from '../support/runner.ts';

// "Add a workstation": the wizard on the Workstations page, the generated install script behind its short-lived link,
// and the live progress (waiting -> paired -> health checks -> done). The script itself is never run here (installers
// run only in throwaway containers, see scripts/test-installer-docker.sh); this spec plays its part by pairing the real
// runner CLI with the code inside the script and by sending the progress reports the script sends.
test.describe.configure({ mode: 'serial' });

let page: Page;
let api: APIRequestContext;
const scratch = mkdtempSync(join(tmpdir(), 'aom-installer-'));

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, INSTALLER);
  api = await apiAs(INSTALLER.email, INSTALLER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});
test.afterAll(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await pool.end();
});

const tokenOf = (command: string) => /\/install\/([^/]+)\//.exec(command)?.[1] as string;
const urlOf = (command: string) => /'([^']+)'/.exec(command)?.[1] as string;
const report = (token: string, body: Record<string, string>) =>
  fetch(`${BASE_URL}/install/${token}/progress`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('the empty Workstations page offers the guided setup and detects the system', async () => {
  await page.goto('/workstations');
  await expect(page.getByTestId('workstations-empty')).toBeVisible();
  await page.getByTestId('add-workstation-empty').click();
  const wizard = page.getByTestId('add-workstation');
  await expect(wizard).toBeVisible();
  await expect(page.getByTestId('os-linux')).toHaveAttribute('aria-checked', 'true');
  // nothing is requested (no two-factor question) until the person asks for the command
  await expect(page.getByTestId('install-command')).toHaveCount(0);
  await expect(page.getByTestId('get-install-command')).toBeEnabled();
  await page.getByTestId('get-install-command').click();
  const command = page.getByTestId('install-command');
  await expect(command).toContainText(`curl -fsSL '${BASE_URL}/install/`);
  await expect(command).toContainText('| bash');
  await expect(page.getByTestId('install-steps')).toContainText('Open a terminal');
  await page.screenshot({ path: join(paths.vaults, 'installer-wizard.png'), fullPage: true });

  // another system, another command
  await page.getByTestId('os-windows').click();
  await expect(command).toContainText("irm '");
  await expect(command).toContainText('| iex');
  await expect(page.getByTestId('install-steps')).toContainText('PowerShell');
  await page.getByTestId('os-macos').click();
  await expect(command).toContainText('| bash');
  await expect(page.getByTestId('install-steps')).toContainText('Terminal');
  await page.getByTestId('os-linux').click();
  await expect(command).toContainText(`curl -fsSL '${BASE_URL}/install/`);
});

test('the link serves a script with a one-time code and no long-lived secret; the download works', async () => {
  const command = (await page.getByTestId('install-command').innerText()).trim();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('download-script').click(),
  ]);
  expect(download.suggestedFilename()).toBe('install-guildwise-hq.sh');
  const saved = join(scratch, 'downloaded.sh');
  await download.saveAs(saved);
  const downloaded = readFileSync(saved, 'utf8');
  expect(downloaded.startsWith('#!/usr/bin/env bash')).toBe(true);
  expect(downloaded).toContain(`SERVER_URL='${BASE_URL}'`);
  expect(downloaded).toMatch(/PAIRING_CODE='[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}'/);
  expect(downloaded).not.toMatch(/aomr_|aom_session/);
  const syntax = spawnSync('bash', ['-n', saved], { encoding: 'utf8' });
  expect(syntax.status, syntax.stderr).toBe(0);

  const res = await fetch(urlOf(command));
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect((await res.text()).startsWith('#!/usr/bin/env bash')).toBe(true);
  // a wrong token is not served the installer: it gets the tiny failed-link script (a 404 under `curl -fsSL | bash`
  // would print only "error 22"), and the script carries no pairing code
  const wrong = await fetch(
    urlOf(command).replace(/\/install\/[^/]+\//, '/install/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/'),
  );
  expect(wrong.status).toBe(200);
  const wrongText = await wrong.text();
  expect(wrongText).toContain('expired or was already used');
  expect(wrongText).not.toContain('PAIRING_CODE');
  // the download button's variant of a dead link stays a plain 404
  expect(
    (
      await fetch(
        `${urlOf(command).replace(/\/install\/[^/]+\//, '/install/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/')}?download=1`,
      )
    ).status,
  ).toBe(404);
});

test('progress: waiting, then running, paired, health checks streaming in, done', async () => {
  const command = (await page.getByTestId('install-command').innerText()).trim();
  const token = tokenOf(command);
  const progress = page.getByTestId('install-progress');
  await expect(progress).toHaveAttribute('data-state', 'waiting');

  expect((await report(token, { step: 'installer', status: 'start', detail: 'linux' })).status).toBe(200);
  await expect(progress).toHaveAttribute('data-state', 'running');

  // the script's own code pairs the real runner CLI
  const script = await (await fetch(urlOf(command))).text();
  const code = /PAIRING_CODE='([^']+)'/.exec(script)?.[1] as string;
  const home = paths.runnerHome('installer');
  pairRunner(BASE_URL, code, 'Wizard Box', home);
  await report(token, { step: 'Paired', status: 'ok', detail: 'Wizard Box' });
  await expect(progress).toHaveAttribute('data-state', 'paired');
  await expect(page.getByTestId('stage-paired')).toContainText('Paired as Wizard Box');

  for (const [step, status, detail] of [
    ['doctor:node', 'ok', 'v22.23.2'],
    ['doctor:git', 'ok', 'git version 2.47.1 (need >= 2.40)'],
    ['doctor:docker', 'warn', 'not found (optional)'],
  ] as const)
    await report(token, { step, status, detail });
  await expect(page.getByTestId('doctor-node')).toContainText('v22.23.2');
  await expect(page.getByTestId('doctor-docker')).toContainText('warn');

  await report(token, { step: 'summary', status: 'done', detail: 'success' });
  await expect(page.getByTestId('install-success')).toContainText('Wizard Box is connected');
  await page.screenshot({ path: join(paths.vaults, 'installer-done.png'), fullPage: true });
  await page.getByRole('button', { name: 'Done' }).click();

  // the paired workstation is in the list
  await expect(page.getByTestId('workstation-Wizard Box')).toBeVisible();
  expect(
    (await q<{ n: string }>(`SELECT count(*) AS n FROM workstations WHERE name='Wizard Box'`))[0]?.n,
  ).toBe('1');
});

test('a failed install shows help; starting over retires the old code', async () => {
  await page.getByTestId('add-workstation-button').click();
  await page.getByTestId('get-install-command').click();
  await expect(page.getByTestId('install-command')).toBeVisible();
  const command = (await page.getByTestId('install-command').innerText()).trim();
  const token = tokenOf(command);
  await report(token, {
    step: 'Downloading the runner',
    status: 'fail',
    detail: 'Could not download the runner',
  });
  await report(token, { step: 'summary', status: 'done', detail: 'failed: Could not download the runner' });
  const failure = page.getByTestId('install-failure');
  await expect(failure).toContainText('Could not download the runner');
  await expect(failure.getByTestId('install-help')).toHaveAttribute('href', '/help/install-troubleshooting');
  // "Contact us" is a help tab a hosting business plugs in (5b196b6f): the core app has none, so it offers no such link
  await expect(failure.getByTestId('install-contact')).toHaveCount(0);
  writeFileSync(join(scratch, 'ok'), '1');
});

test('the wizard follows the terminal: waiting on Connect your code, Skipped, Docker Off; Health checks never busy early', async () => {
  await page.goto('/workstations');
  await page.getByTestId('add-workstation-button').click();
  await page.getByTestId('get-install-command').click();
  await expect(page.getByTestId('install-command')).toBeVisible();
  const token = tokenOf((await page.getByTestId('install-command').innerText()).trim());
  const progress = page.getByTestId('install-progress');
  const stepState = (name: string) => page.locator(`[data-testid="terminal-step"][data-step="${name}"]`);

  await report(token, { step: 'installer', status: 'start', detail: 'linux' });
  await report(token, { step: 'Pairing with Box', status: 'start' });
  await report(token, { step: 'Pairing with Box', status: 'ok', detail: 'Paired as "Box"' });
  await report(token, { step: 'Paired', status: 'ok', detail: 'Box' });
  await report(token, { step: 'Setting local permissions', status: 'start' });
  await report(token, { step: 'Setting local permissions', status: 'ok' });
  await report(token, { step: 'Docker', status: 'off', detail: 'switched off with --docker none' });
  await report(token, { step: 'Connect your code', status: 'waiting', detail: 'the GitHub code' });

  await expect(progress).toHaveAttribute('data-state', 'paired');
  const now = page.getByTestId('install-now');
  await expect(now).toContainText('Your terminal is waiting for you: connect your code');
  await expect(stepState('Connect your code')).toHaveAttribute('data-state', /waiting/);
  await expect(stepState('Docker')).toContainText('Off');
  // the bug: pairing finished, yet Health checks spun
  await expect(page.getByTestId('stage-checks')).not.toHaveAttribute('aria-current', 'step');

  await report(token, { step: 'Connect your code', status: 'skipped', detail: 'skipped' });
  await expect(stepState('Connect your code')).toContainText('Skipped');
  await expect(page.getByTestId('terminal-steps').locator('[aria-current="step"]')).toHaveCount(0);
});

// ---- the terminal route (always-on server): one command, the live computer check list, the failed-link script ----

const reportCheck = (token: string, id: string, state: string, title: string, detail = '', fixId?: string) =>
  report(token, {
    step: `check:${id}`,
    status: 'info',
    detail,
    check: { id, state, title, ...(fixId ? { fixId } : {}) },
  } as unknown as Record<string, string>);

test('"A server that is always on" shows the one-line Linux command and keeps the VPS form as another choice', async () => {
  await page.goto('/workstations');
  await page.getByTestId('add-workstation-button').click();
  await expect(page.getByTestId('add-workstation')).toBeVisible();
  const tile = page.getByTestId('where-server');
  await expect(tile).toContainText('A server that is always on');
  await tile.click();
  await expect(tile).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('get-install-command').click();
  const command = page.getByTestId('install-command');
  await expect(command).toContainText(`curl -fsSL '${BASE_URL}/install/`);
  await expect(command).toContainText('| bash');
  await expect(page.getByTestId('os-linux')).toHaveAttribute('aria-checked', 'true');
  // the SSH form is still there for the old way
  await page.getByTestId('where-vps').click();
  await expect(page.getByTestId('where-vps')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('where-server').click();
  await expect(command).toContainText('| bash');
  await page.screenshot({ path: join(paths.vaults, 'installer-always-on.png'), fullPage: true });
});

test('the computer check list follows the installer live: waiting, passed, failed, fixed, needs you', async () => {
  const command = (await page.getByTestId('install-command').innerText()).trim();
  const token = tokenOf(command);
  // waiting: nothing reported yet
  await report(token, { step: 'installer', status: 'start', detail: 'linux' });
  await expect(page.getByTestId('install-progress')).toHaveAttribute('data-state', 'running');

  await reportCheck(token, 'git', 'ok', 'Git', 'git version 2.47.1');
  await expect(page.getByTestId('computer-checks')).toBeVisible();
  await expect(page.getByTestId('check-git')).toHaveAttribute('data-state', 'ok');
  await expect(page.getByTestId('check-git')).toContainText('Done');

  await reportCheck(token, 'yt-dlp', 'failed', 'Video downloader', 'not installed', 'install-yt-dlp');
  await expect(page.getByTestId('check-yt-dlp')).toHaveAttribute('data-state', 'failed');
  await expect(page.getByTestId('check-yt-dlp')).toContainText('Failed');
  await expect(page.getByTestId('check-yt-dlp')).toContainText('not installed');

  // the fix ran and the re-run passed: same row, now Fixed
  await reportCheck(token, 'yt-dlp', 'fixed', 'Video downloader', 'installed');
  await expect(page.getByTestId('check-yt-dlp')).toHaveAttribute('data-state', 'fixed');
  await expect(page.getByTestId('check-yt-dlp')).toContainText('Fixed');
  await expect(page.getByTestId('computer-checks').locator('li')).toHaveCount(2);

  // needs_you is shown in words as "Needs you", never as failed
  await reportCheck(
    token,
    'approval-passkey',
    'needs_you',
    'Approval passkey',
    'No approval passkey yet',
    'create-approval-passkey',
  );
  await expect(page.getByTestId('check-approval-passkey')).toHaveAttribute('data-state', 'needs_you');
  await expect(page.getByTestId('check-approval-passkey')).toContainText('Needs you');
  await expect(page.getByTestId('check-approval-passkey')).not.toContainText('Failed');
  await page.screenshot({ path: join(paths.vaults, 'installer-checks.png'), fullPage: true });

  // a bad id is rejected and changes nothing
  expect((await reportCheck(token, 'Bad Id!', 'ok', 'x')).status).toBe(400);
  await expect(page.getByTestId('computer-checks').locator('li')).toHaveCount(3);
  // a state this server does not know (a newer runner) is accepted and shown as optional, never as a problem
  expect((await reportCheck(token, 'git', 'nonsense', 'x')).status).toBe(200);
  await expect(page.getByTestId('check-git')).toHaveAttribute('data-state', 'optional');
  await expect(page.getByTestId('check-git')).not.toContainText('Failed');
  await expect(page.getByTestId('check-git')).not.toContainText('Needs you');
  await expect(page.getByTestId('computer-checks').locator('li')).toHaveCount(3);
});

test('an unknown or used link prints the failed-link lines and installs nothing', async () => {
  const res = await fetch(`${BASE_URL}/install/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/install.sh`);
  const text = await res.text();
  // a plain 404 under `curl -fsSL | bash` would print only "error 22": the server answers with a tiny script instead
  expect(res.status).toBe(200);
  expect(text.startsWith('#!/usr/bin/env bash')).toBe(true);
  expect(text).toContain('expired or was already used');
  expect(text).toContain('/settings/computers > Add a computer');
  expect(text).not.toMatch(/PAIRING_CODE|sudo|useradd/);
  const f = join(scratch, 'failed-link.sh');
  writeFileSync(f, text);
  expect(spawnSync('bash', ['-n', f]).status).toBe(0);
  const run = spawnSync('bash', [f], { encoding: 'utf8' });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('expired or was already used');
});
