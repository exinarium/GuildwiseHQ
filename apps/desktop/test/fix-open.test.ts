import {
  type AppChecks,
  type AppStatus,
  AppStatusSchema,
  PREFLIGHT_FIXES,
  type PreflightCheck,
  type ResolvedFix,
  resolveFix,
} from '@aom/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Controller, type ControllerDeps } from '../src/core/controller.ts';
import { type CheckLine, fixUrl, setupView } from '../src/core/setup-steps.ts';
import { WORDS } from '../src/core/words.ts';
import { Line } from '../src/renderer/App.tsx';

/**
 * Every Needs you line in the app has a button: Fix when the app can run the fix, Open (the fix's web page in the
 * default browser) when the person does it themselves (sign in to an AI, create the passkey, add an SSH key, …).
 */
const rec = (id: string, state: PreflightCheck['state'], fixId?: string): PreflightCheck => ({
  id,
  title: id,
  detail: `${id} says ${state}`,
  state,
  ...(fixId ? { fixId } : {}),
});
const WEB = { server: 'https://hq.example.com', computerId: 'ws_123' };
const MANUAL = Object.values(PREFLIGHT_FIXES)
  .filter((f) => f.runAs === 'manual')
  .map((f) => f.id);
const fixesOf = (ids: string[]): Record<string, ResolvedFix> =>
  Object.fromEntries(ids.map((id) => [id, resolveFix(id, 'darwin') as ResolvedFix]));
const lines = (v: ReturnType<typeof setupView>): CheckLine[] => [
  ...v.steps.flatMap((s) => s.checks),
  ...v.more,
];

describe('Open button for a fix the person does', () => {
  it('gives every manual Needs you line an Open button with its web page', () => {
    const checks = MANUAL.map((id) => rec(`check-${id}`, 'needs_you', id));
    const v = setupView({ version: 1, checks }, fixesOf(MANUAL), 'darwin', undefined, 'Acme', WEB);
    for (const id of MANUAL) {
      const l = lines(v).find((x) => x.id === `check-${id}`);
      expect(l?.button, id).toBe('open');
      expect(l?.href, id).toMatch(/^https:\/\/hq\.example\.com\//);
    }
    expect(lines(v).find((l) => l.id === 'check-sign-in-ai')?.href).toBe(
      'https://hq.example.com/settings/ai',
    );
    expect(lines(v).find((l) => l.id === 'check-create-approval-passkey')?.href).toBe(
      'https://hq.example.com/settings/computers/ws_123/approvals',
    );
    // Open is no Fix: Fix all stays off when only manual fixes are left
    expect(v.fixAll).toBe(false);
  });

  it('every Needs you line has a button, Fix where the app can run it, Open otherwise', () => {
    const v = setupView(
      {
        version: 1,
        checks: [
          rec('docker-daemon', 'needs_you', 'set-up-docker'),
          rec('claude-cli', 'needs_you', 'sign-in-ai'),
          rec('passkey', 'needs_you', 'create-approval-passkey'),
          rec('git-host', 'failed', 'add-ssh-key'),
        ],
      },
      fixesOf(['set-up-docker', 'sign-in-ai', 'create-approval-passkey', 'add-ssh-key']),
      'darwin',
      undefined,
      'Acme',
      WEB,
    );
    const needs = lines(v).filter((l) => l.state === 'needs_you' || l.state === 'failed');
    expect(needs).toHaveLength(4);
    for (const l of needs) expect(l.button, l.id).toBeDefined();
    expect(lines(v).find((l) => l.id === 'docker-daemon')?.button).toBe('fix');
    expect(lines(v).find((l) => l.id === 'claude-cli')?.button).toBe('open');
  });

  it('shows no Open button on ok, off or warning lines', () => {
    const v = setupView(
      {
        version: 1,
        checks: [
          rec('claude-cli', 'ok', 'sign-in-ai'),
          rec('docker-daemon', 'optional', 'set-up-docker'),
          rec('free-disk', 'warning', 'free-disk-space'),
        ],
      },
      fixesOf(['sign-in-ai', 'set-up-docker', 'free-disk-space']),
      'darwin',
      undefined,
      'Acme',
      WEB,
    );
    for (const l of lines(v)) expect(l.button, l.id).toBeUndefined();
  });

  it('an older runner that names no server: no Open button, the line stays as it was', () => {
    const v = setupView(
      { version: 1, checks: [rec('claude-cli', 'needs_you', 'sign-in-ai')] },
      fixesOf(['sign-in-ai']),
      'darwin',
    );
    expect(lines(v)[0]?.button).toBeUndefined();
  });

  it('builds the address only from an http(s) server and a known fix', () => {
    expect(fixUrl(WEB, 'sign-in-ai')).toBe('https://hq.example.com/settings/ai');
    expect(fixUrl({ ...WEB, server: 'https://hq.example.com/' }, 'free-disk-space')).toBe(
      'https://hq.example.com/settings/computers#computer-ws_123',
    );
    expect(fixUrl({ ...WEB, server: 'javascript:alert(1)' }, 'sign-in-ai')).toBeUndefined();
    expect(fixUrl({ ...WEB, server: 'not a url' }, 'sign-in-ai')).toBeUndefined();
    expect(fixUrl(WEB, 'no-such-fix')).toBeUndefined();
    expect(fixUrl(undefined, 'sign-in-ai')).toBeUndefined();
    expect(fixUrl({ ...WEB, computerId: 'a/b' }, 'create-approval-passkey')).toBe(
      'https://hq.example.com/settings/computers/a%2Fb/approvals',
    );
  });

  it('renders the Open button on the line, and a click asks for that line', () => {
    const onFix = vi.fn();
    const line: CheckLine = {
      id: 'claude-cli',
      title: 'AI sign-in',
      detail: 'Sign in to an AI.',
      state: 'needs_you',
      stateLabel: 'needs you',
      button: 'open',
      href: 'https://hq.example.com/settings/ai',
    };
    const html = renderToStaticMarkup(createElement(Line, { line, onFix }));
    expect(html).toContain(`<button type="button">${WORDS.open}</button>`);
  });
});

describe('controller: Open', () => {
  const status = (org: AppStatus['organizations'][number]): AppStatus => ({
    version: '1.12.0',
    instance: null,
    runnerUser: 'guildwise-runner',
    paired: true,
    computerName: 'desk',
    organizations: [org],
  });
  const checks: AppChecks = {
    report: { version: 1, checks: [rec('claude-cli', 'needs_you', 'sign-in-ai')] },
    fixes: fixesOf(['sign-in-ai']),
  };
  const make = (s: AppStatus) => {
    const openUrl = vi.fn();
    const elevate = vi.fn();
    const fix = vi.fn();
    const deps: ControllerDeps = {
      os: 'darwin',
      adminTool: '/usr/local/lib/guildwise/guildwise-admin',
      elevate,
      readService: vi.fn(async () => ({ state: 'running' as const })),
      api: () => ({
        status: async () => s,
        checks: async () => checks,
        fix,
        pair: async () => ({ ok: true, detail: '' }),
      }),
      prepareInstall: vi.fn(),
      readProgress: async () => '',
      openUrl,
    };
    return { c: new Controller(deps), openUrl, elevate, fix };
  };

  it('opens the fix page in the browser and runs nothing', async () => {
    const t = make(
      status({ name: 'hq.example.com', connected: true, server: WEB.server, computerId: WEB.computerId }),
    );
    await t.c.refresh();
    await t.c.fix('claude-cli');
    expect(t.openUrl).toHaveBeenCalledWith('https://hq.example.com/settings/ai');
    expect(t.elevate).not.toHaveBeenCalled();
    expect(t.fix).not.toHaveBeenCalled();
  });

  it('with an older runner (no server in its status) opens nothing', async () => {
    const t = make(status({ name: 'hq.example.com', connected: true }));
    await t.c.refresh();
    await t.c.fix('claude-cli');
    expect(t.openUrl).not.toHaveBeenCalled();
  });
});

describe('app status', () => {
  it('reads a status with and without the server and computer id', () => {
    const old = { version: '1.11.0', instance: null, runnerUser: 'r', paired: true, computerName: 'd' };
    expect(
      AppStatusSchema.parse({ ...old, organizations: [{ name: 'a', connected: true }] }).organizations[0],
    ).toEqual({ name: 'a', connected: true });
    expect(
      AppStatusSchema.parse({
        ...old,
        organizations: [{ name: 'a', connected: true, server: WEB.server, computerId: 'ws_1' }],
      }).organizations[0],
    ).toEqual({ name: 'a', connected: true, server: WEB.server, computerId: 'ws_1' });
  });
});
