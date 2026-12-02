import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_PROJECTS,
  type Readiness,
  ReadinessLog,
  readinessLines,
  readReadiness,
  readyExitCode,
  settle,
  waitReady,
} from '../src/health/readiness.ts';

const T0 = Date.parse('2026-12-02T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const base = (over: Partial<Readiness> = {}): Readiness => ({
  connectedAt: iso(T0),
  lastEventAt: iso(T0),
  clones: {},
  projects: {},
  ...over,
});
const LATE = T0 + 120_000;

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('settle', () => {
  it('no projects, connected, after the first minute and quiet: settled', () => {
    expect(settle(true, base(), LATE)).toBe(true);
  });
  it('not connected: never settled', () => {
    expect(settle(false, base(), LATE)).toBe(false);
  });
  it('inside the first 60 s: not settled', () => {
    expect(settle(true, base(), T0 + 59_000)).toBe(false);
  });
  it('a project preparing or a clone running: not settled', () => {
    expect(
      settle(true, base({ projects: { p: { repos: ['web'], state: 'preparing', at: iso(T0) } } }), LATE),
    ).toBe(false);
    expect(settle(true, base({ clones: { r: { name: 'web', state: 'cloning', at: iso(T0) } } }), LATE)).toBe(
      false,
    );
  });
  it('ready, held or failed after the quiet time: settled', () => {
    for (const state of ['ready', 'held', 'failed'] as const)
      expect(settle(true, base({ projects: { p: { repos: ['web'], state, at: iso(T0) } } }), LATE)).toBe(
        true,
      );
  });
  it('something new less than the quiet time ago: not settled', () => {
    expect(settle(true, base({ lastEventAt: iso(LATE - 10_000) }), LATE)).toBe(false);
  });
});

describe('readinessLines and the exit code', () => {
  it('no projects: one ok line, exit 0', () => {
    const l = readinessLines(true, base());
    expect(l).toEqual([
      { tag: 'ok', text: expect.stringContaining('projects: none for this workstation yet') },
    ]);
    expect(readyExitCode(l)).toBe(0);
  });
  it('a ready project: ok with its summary, exit 0', () => {
    const l = readinessLines(
      true,
      base({
        projects: {
          p: {
            repos: ['website', 'api'],
            state: 'ready',
            summary: 'Ready: Node.js 22.23.5, pnpm 12.8.1',
            at: '',
          },
        },
      }),
    );
    expect(l).toEqual([{ tag: 'ok', text: 'project website, api: Ready: Node.js 22.23.5, pnpm 12.8.1' }]);
    expect(readyExitCode(l)).toBe(0);
  });
  it('Docker missing: FAIL with the reason and the fix, exit 1', () => {
    const l = readinessLines(
      true,
      base({
        projects: {
          p: {
            repos: ['website'],
            state: 'failed',
            summary: 'Docker is not available to the runner',
            fix: 'run the installer again and choose Docker',
            at: '',
          },
        },
      }),
    );
    expect(l[0]).toEqual({
      tag: 'FAIL',
      text: 'project website: Docker is not available to the runner. Fix: run the installer again and choose Docker',
    });
    expect(readyExitCode(l)).toBe(1);
  });
  it('a held project names the approvals page and what is beyond, exit 1', () => {
    const l = readinessLines(
      true,
      base({
        projects: {
          p: {
            repos: ['api'],
            state: 'held',
            summary: 'install the dependencies of api',
            beyond: ['this repository was added after the Standard profile was accepted'],
            at: '',
          },
        },
      }),
      'http://127.0.0.1:47650/',
    );
    expect(l[0]?.tag).toBe('held');
    expect(l[0]?.text).toBe(
      'project api: install the dependencies of api waits for your yes on Approvals on this computer (http://127.0.0.1:47650/): this repository was added after the Standard profile was accepted',
    );
    expect(readyExitCode(l)).toBe(1);
  });
  it('a failed clone is a FAIL line', () => {
    const l = readinessLines(
      true,
      base({ clones: { r: { name: 'api', state: 'failed', detail: 'authentication failed', at: '' } } }),
    );
    expect(l[0]?.tag).toBe('FAIL');
    expect(l[0]?.text).toContain('repository api: could not clone: authentication failed');
  });
  it('preparing is a wait line, exit 4', () => {
    const l = readinessLines(true, base({ projects: { p: { repos: ['web'], state: 'preparing', at: '' } } }));
    expect(l).toEqual([{ tag: 'wait', text: 'project web: still preparing' }]);
    expect(readyExitCode(l)).toBe(4);
  });
  it('not connected is a FAIL', () => {
    const l = readinessLines(false, base());
    expect(l[0]?.tag).toBe('FAIL');
    expect(readyExitCode(l)).toBe(1);
  });
});

describe('waitReady', () => {
  const run = async (states: Readiness[], connected = true, waitMs = 900_000) => {
    let now = T0;
    let i = 0;
    const out: string[] = [];
    const code = await waitReady(
      {
        connected: () => connected,
        read: () => states[Math.min(i, states.length - 1)] as Readiness,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          i++;
        },
        print: (l) => out.push(l),
      },
      { waitMs, pollMs: 3_000 },
    );
    return { code, out, waited: now - T0 };
  };

  it('waits while preparing, then prints the ready line and exits 0', async () => {
    const preparing = base({ projects: { p: { repos: ['web'], state: 'preparing', at: '' } } });
    const ready = base({
      lastEventAt: iso(T0 + 30_000),
      projects: { p: { repos: ['web'], state: 'ready', summary: 'Ready (pnpm 12.8.1)', at: '' } },
    });
    const r = await run([preparing, preparing, preparing, ready]);
    expect(r.code).toBe(0);
    expect(r.out).toEqual(['ok    project web: Ready (pnpm 12.8.1)']);
    expect(r.waited).toBeGreaterThanOrEqual(60_000);
  });

  it('times out while preparing: exit 4 and a wait line', async () => {
    const preparing = base({ projects: { p: { repos: ['web'], state: 'preparing', at: '' } } });
    const r = await run([preparing], true, 30_000);
    expect(r.code).toBe(4);
    expect(r.out).toEqual(['wait  project web: still preparing']);
  });

  it('a wait shorter than the first minute with nothing yet: still preparing, never a false Ready', async () => {
    const r = await run([base()], true, 10_000);
    expect(r.code).toBe(4);
    expect(r.out.join('\n')).not.toContain('none for this workstation');
  });

  it('without --wait: prints the state as it is now', async () => {
    const r = await run([base()], true, 0);
    expect(r.code).toBe(0);
    expect(r.waited).toBe(0);
  });

  it('not connected until the wait ran out: exit 1', async () => {
    const r = await run([base()], false, 9_000);
    expect(r.code).toBe(1);
    expect(r.out[0]).toContain('FAIL  runner: not connected');
  });
});

/** A clock that moves one second forward on every read. */
function ticking(): () => Date {
  let t = T0;
  return () => {
    t += 1000;
    return new Date(t);
  };
}

describe('ReadinessLog', () => {
  it('writes atomically with mode 600 and reads back what happened', () => {
    dir = mkdtempSync(join(tmpdir(), 'readiness-'));
    const file = join(dir, 'readiness.json');
    const log = new ReadinessLog(file, ticking());
    log.connected();
    log.cloneStart('github.com/acme/web', 'web');
    log.cloneEnd('github.com/acme/web', 'web', { ok: true, state: 'cloned', detail: 'Cloned' });
    log.cloneStart('github.com/acme/api', 'api');
    log.cloneEnd('github.com/acme/api', 'api', {
      ok: false,
      state: 'failed',
      error: 'authentication failed',
    });
    log.ensureStart('p1', ['web']);
    log.ensureEnd('p1', ['web'], {
      state: 'failed',
      summary: 'Docker is missing',
      tools: [{ stack: 'docker', tool: 'docker', status: 'missing', fix: 'install Docker' }],
    });
    log.ensureHeld('p2', ['api'], 'install the dependencies of api', ['beyond it']);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const r = readReadiness(file);
    expect(r.connectedAt).toBe(iso(T0 + 1000));
    expect(r.clones['github.com/acme/web']?.state).toBe('cloned');
    expect(r.clones['github.com/acme/api']).toMatchObject({
      state: 'failed',
      detail: 'authentication failed',
    });
    expect(r.projects.p1).toMatchObject({
      state: 'failed',
      summary: 'Docker is missing',
      fix: 'install Docker',
    });
    expect(r.projects.p2).toMatchObject({ state: 'held', beyond: ['beyond it'] });
    expect(JSON.parse(readFileSync(file, 'utf8')).lastEventAt).toBe(iso(T0 + 8000));
  });

  it('keeps the newest projects only', () => {
    dir = mkdtempSync(join(tmpdir(), 'readiness-'));
    const log = new ReadinessLog(join(dir, 'r.json'), ticking());
    for (let i = 0; i < MAX_PROJECTS + 5; i++) log.ensureStart(`p${i}`, ['x']);
    const r = log.snapshot();
    expect(Object.keys(r.projects)).toHaveLength(MAX_PROJECTS);
    expect(r.projects.p0).toBeUndefined();
    expect(r.projects[`p${MAX_PROJECTS + 4}`]).toBeDefined();
  });

  it('a missing or broken file reads as empty', () => {
    expect(readReadiness('/nonexistent/readiness.json')).toEqual({ clones: {}, projects: {} });
  });

  it('a write it cannot make is ignored', () => {
    const log = new ReadinessLog('/nonexistent/dir/readiness.json');
    expect(() => log.connected()).not.toThrow();
  });
});
