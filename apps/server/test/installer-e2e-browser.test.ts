import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renderBash } from '../src/installer/render.ts';
import { runSh, type ShSetup, shHome } from './helpers/installer-sh.ts';

/**
 * The end-to-end test browser offer (setup screen item 11): the installer only passes the person's choice on to
 * `guildwise-runner setup`, which shows the line and runs the install. With no choice, no flag is passed, so setup's
 * default (No) applies. It has no install step of its own.
 */
let setup: ShSetup;
afterEach(() => setup?.cleanup());

const STUB_SETUP = [
  'setup_supported() { return 0; }',
  'detect_docker() { DOCKER_FOUND=none; DOCKER_SOCKET=""; }',
  'apply_root_choices() { :; }',
  'stop_dedicated_service() { :; }',
  'as_runner() { echo "as_runner $*" >> "$STUB_LOG"; }',
  'runner() { echo "runner $*" >> "$STUB_LOG"; }',
  'interactive() { return 1; }',
  'RUNNER_MODE=dedicated; RUNNER_AS=guildwise-runner; RUNNER_NAME=guildwise-runner; RUNNER_HOME=/home/guildwise-runner',
].join('\n');

const setupLine = (args: string[], env: Record<string, string> = {}) => {
  setup = shHome();
  const r = runSh(setup, `parse_flags "$@"; ${STUB_SETUP}\nset_local_permissions`, { args, env });
  return { r, line: r.log.split('\n').find((l) => l.startsWith('runner setup')) ?? '' };
};

describe('installer: the end-to-end test browser choice', () => {
  it('--with-playwright-browser reaches runner setup (accept)', () => {
    const { r, line } = setupLine(['--with-playwright-browser']);
    expect(r.status, r.stderr).toBe(0);
    expect(line).toContain('--with-playwright-browser');
    expect(line).not.toContain('--no-playwright-browser');
  });

  it('--no-playwright-browser reaches runner setup (decline)', () => {
    const { r, line } = setupLine(['--no-playwright-browser']);
    expect(r.status, r.stderr).toBe(0);
    expect(line).toContain('--no-playwright-browser');
    expect(line).not.toContain('--with-playwright-browser');
  });

  it.each([
    ['1', '--with-playwright-browser'],
    ['yes', '--with-playwright-browser'],
    ['0', '--no-playwright-browser'],
    ['no', '--no-playwright-browser'],
  ])('GUILDWISE_WITH_PLAYWRIGHT_BROWSER=%s passes %s (Windows forwards it)', (v, flag) => {
    const { r, line } = setupLine([], { GUILDWISE_WITH_PLAYWRIGHT_BROWSER: v });
    expect(r.status, r.stderr).toBe(0);
    expect(line).toContain(flag);
  });

  it('with no choice no flag is passed (setup keeps No)', () => {
    const { r, line } = setupLine([]);
    expect(r.status, r.stderr).toBe(0);
    expect(line).toContain('runner setup');
    expect(line).not.toContain('playwright-browser');
  });

  it('a bad variable value is refused', () => {
    setup = shHome();
    const r = runSh(setup, 'parse_flags "$@"', { env: { GUILDWISE_WITH_PLAYWRIGHT_BROWSER: 'maybe' } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('GUILDWISE_WITH_PLAYWRIGHT_BROWSER is 1 or 0');
  });

  it('the note before the screen names the browser', () => {
    const { r } = setupLine([]);
    expect(r.stdout).toContain('the browser for end-to-end tests');
  });

  it.each(['linux', 'macos'] as const)('%s: --help lists both flags; no install step of its own', (os) => {
    const s = renderBash(os, {
      serverUrl: 'https://hq.example.com',
      pairingCode: 'ABCD-EFGH',
      sessionToken: 'tok_0123456789abcdefghij',
      workstationName: 'Desk',
      release: { version: '1.2.3', sha256: 'f'.repeat(64) },
      generatedAt: new Date('2026-10-07T08:00:00Z'),
      expiresAt: new Date('2026-10-07T08:30:00Z'),
    });
    expect(s).toContain('--with-playwright-browser\n--no-playwright-browser');
    expect(s).not.toMatch(/runner\S* playwright-browser install|extras install playwright/);
  });

  it('windows forwards GUILDWISE_WITH_PLAYWRIGHT_BROWSER into WSL', () => {
    const ps = readFileSync(join(__dirname, '../src/installer/templates/windows.ps1'), 'utf8');
    const line = ps.split('\n').find((l) => l.startsWith('$ForwardedVars')) ?? '';
    expect(line).toContain("'GUILDWISE_WITH_PLAYWRIGHT_BROWSER'");
  });
});
