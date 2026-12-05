import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LocalStep } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { Approvals, ceilingStepHint } from '../src/policy/approvals.ts';
import { beyondCeiling, beyondCeilingItems } from '../src/policy/gate.ts';
import { HeldStore } from '../src/policy/held.ts';
import { PasskeyStore } from '../src/policy/passkey-store.ts';
import { DEFAULT_POLICY, type Policy, PolicySchema } from '../src/policy/schema.ts';
import { PolicyStore } from '../src/policy/store.ts';

/**
 * A12.3: what a server switch asks beyond the local ceiling is one local step per folder (or Docker), whatever the number
 * of requests that ask, and the step drops by itself once the ceiling covers it.
 */
const CLI = '/home/guildwise-runner/.local/bin/guildwise-runner';
const policyOf = (over: Partial<Policy> = {}): Policy =>
  PolicySchema.parse({ ...DEFAULT_POLICY, setupDone: true, ...over });
const access = (over = {}) => ({
  allowInstall: false,
  allowDocker: false,
  sudo: false,
  allowedPaths: [] as string[],
  ...over,
});
const inRoots = (p: string, roots: readonly string[]) => roots.some((r) => p === r || p.startsWith(`${r}/`));

describe('beyondCeilingItems', () => {
  it('names Docker and each folder the ceiling does not cover, and beyondCeiling keeps its strings', () => {
    const p = policyOf({ ceiling: { docker: false, mountRoots: ['/srv'], containerEgress: false } });
    const a = access({ allowDocker: true, allowedPaths: ['/srv/app', '/etc', '/opt/x'] });
    expect(beyondCeilingItems(p, a, inRoots)).toEqual([
      { kind: 'docker' },
      { kind: 'folder', path: '/etc' },
      { kind: 'folder', path: '/opt/x' },
    ]);
    expect(beyondCeiling(p, a, inRoots)).toEqual(['Docker', 'the folder /etc', 'the folder /opt/x']);
  });

  it('nothing is beyond when the ceiling covers everything', () => {
    const p = policyOf({ ceiling: { docker: true, mountRoots: ['/srv'], containerEgress: false } });
    expect(beyondCeilingItems(p, access({ allowDocker: true, allowedPaths: ['/srv/a'] }), inRoots)).toEqual(
      [],
    );
  });
});

function env(covers?: (path: string, p: Policy) => boolean, windowPort?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'aom-ceil-'));
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true });
  const sent: (LocalStep[] | undefined)[] = [];
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const approvals = new Approvals({
    policy: store,
    held: new HeldStore(dir),
    passkeys: new PasskeyStore(dir),
    pairing: '/data/pairing-1',
    serverOrigin: 'https://hq.example',
    send: (_type, payload) => {
      sent.push(payload.steps);
    },
    execute: async () => undefined,
    refuse: () => undefined,
    log,
    cli: CLI,
    ...(covers ? { ceilingCovers: covers } : {}),
    ...(windowPort ? { windowPort } : {}),
  });
  const step = (key: string, match: string[]) =>
    approvals.needStep({ key, kind: 'devops.ceiling', summary: 'x', match });
  return { store, approvals, step, sent, log };
}

describe('the devops.ceiling local step', () => {
  it('two requests for the same folder leave one step, with no command', () => {
    const t = env();
    expect(t.step('devops.ceiling:folder:abc', ['folder', '/srv/app'])).toBeNull();
    t.step('devops.ceiling:folder:abc', ['folder', '/srv/app']);
    t.step('devops.ceiling:folder:def', ['folder', '/srv/other']);
    expect(t.approvals.listSteps().map((s) => s.key)).toEqual([
      'devops.ceiling:folder:abc',
      'devops.ceiling:folder:def',
    ]);
  });

  it('a folder step drops once the ceiling covers it; the others stay', () => {
    let covered = false;
    const t = env((path) => covered && path === '/srv/app');
    t.step('devops.ceiling:folder:abc', ['folder', '/srv/app']);
    t.step('devops.ceiling:folder:def', ['folder', '/srv/other']);
    expect(t.approvals.listSteps()).toHaveLength(2);
    covered = true;
    expect(t.approvals.listSteps().map((s) => s.key)).toEqual(['devops.ceiling:folder:def']);
  });

  it('a folder step stays while nothing can say the ceiling covers it (today)', () => {
    const t = env();
    t.step('devops.ceiling:folder:abc', ['folder', '/srv/app']);
    expect(t.approvals.listSteps()).toHaveLength(1);
  });

  it('the Docker step drops once the ceiling allows Docker', () => {
    const t = env();
    t.store.write({ ...t.store.get(), ceiling: { ...t.store.get().ceiling, docker: false } });
    t.step('devops.ceiling:docker', ['docker']);
    expect(t.approvals.listSteps()).toHaveLength(1);
    t.store.write({ ...t.store.get(), ceiling: { ...t.store.get().ceiling, docker: true } });
    expect(t.approvals.listSteps()).toHaveLength(0);
  });
});

describe('the devops.ceiling step points at the approvals page, never at setup', () => {
  // the three shapes the runner raises: a DevOps write (per request), a request start (Docker, a folder), a recipe
  const SHAPES = [
    {
      key: 'devops.ceiling:req-1',
      summary: 'DevOps needs to write in /srv/app, above the limit set on this computer',
      match: ['folder', '/srv/app'],
    },
    { key: 'devops.ceiling:docker', summary: 'DevOps asked for Docker, above the limit', match: ['docker'] },
    {
      key: 'devops.ceiling:folder:abc',
      summary: 'DevOps asked for the folder /opt/x, above the limit',
      match: ['folder', '/opt/x'],
    },
    {
      key: 'devops.ceiling:recipe:p1',
      summary: 'the test services of GWP ask for internet, above the limit',
    },
  ];

  it('each step names Approvals > ceiling with the address, and carries and sends no command', () => {
    const t = env(undefined, () => 47613);
    t.store.write({ ...t.store.get(), ceiling: { docker: false, mountRoots: [], containerEgress: false } });
    for (const s of SHAPES) t.approvals.needStep({ ...s, kind: 'devops.ceiling' });
    const lines = t.log.info.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(SHAPES.length);
    for (const line of lines) {
      expect(line).toContain('Approvals on this computer > The most DevOps may get');
      expect(line).toContain('http://127.0.0.1:47613/#ceiling');
      expect(line).not.toMatch(/ setup\b/);
    }
    const records = t.approvals.listSteps();
    expect(records.map((r) => r.key)).toEqual(SHAPES.map((s) => s.key));
    for (const r of records) expect(r.command).toBeUndefined();
    const last = t.sent.at(-1) ?? [];
    expect(last.map((s) => s.key)).toEqual(SHAPES.map((s) => s.key));
    for (const s of last) expect(s).not.toHaveProperty('command');
    expect(JSON.stringify(t.sent)).not.toMatch(/setup/);
  });

  it('a waiting step is logged once; a new page address logs it again', () => {
    let port = 47613;
    const t = env(undefined, () => port);
    const approvals = t.approvals;
    approvals.needStep({
      key: 'devops.ceiling:folder:abc',
      kind: 'devops.ceiling',
      summary: 'x',
      match: ['folder', '/opt/x'],
    });
    approvals.needStep({
      key: 'devops.ceiling:folder:abc',
      kind: 'devops.ceiling',
      summary: 'x',
      match: ['folder', '/opt/x'],
    });
    expect(t.log.info).toHaveBeenCalledTimes(1);
    port = 47700;
    approvals.needStep({
      key: 'devops.ceiling:folder:abc',
      kind: 'devops.ceiling',
      summary: 'x',
      match: ['folder', '/opt/x'],
    });
    expect(t.log.info).toHaveBeenCalledTimes(2);
    expect(String(t.log.info.mock.calls[1]?.[0])).toContain('http://127.0.0.1:47700/#ceiling');
  });

  it('the hint names the page without an address while the page has not started', () => {
    expect(ceilingStepHint(47613)).toBe(
      'Raise the limit in Approvals on this computer > The most DevOps may get: http://127.0.0.1:47613/#ceiling',
    );
    expect(ceilingStepHint(undefined)).toContain('Approvals on this computer > The most DevOps may get');
    expect(ceilingStepHint(undefined)).not.toMatch(/setup|http/);
  });

  it('the runner raises no ceiling step with a command verb', () => {
    const src = readFileSync(join(import.meta.dirname, '../src/runner.ts'), 'utf8');
    const blocks = src.split("kind: 'devops.ceiling'").slice(1);
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (const b of blocks) expect(b.slice(0, b.indexOf('});'))).not.toMatch(/verb:/);
  });
});
