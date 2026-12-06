import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ShiftBrief } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { Logger } from '../src/log.ts';
import { protectedBranchesOf } from '../src/shifts/supervisor.ts';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, sh, tmp, waitUntil } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * The shift start reads origin's base and default branch from origin (never the clone's `origin/<base>` or `origin/HEAD`),
 * persists them for a resume, and only an origin-read base feeds the check proposal.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const OUTCOMES: ShiftBrief['shift']['outcomes'] = [
  { id: 'handoff', label: 'Hand off for review', kind: 'success', data: 'buildHandoff' },
];
const EVIDENCE = {
  buildEvidence: {
    commands: [
      { kind: 'build', command: 'mock build', status: 'passed', result: 'ok' },
      { kind: 'test', command: 'mock tests', status: 'passed', result: '3 passed' },
    ],
  },
};
const handoff = { report: { kind: 'outcome', outcomeId: 'handoff', note: 'done', data: EVIDENCE } };

type Proposal = { method: string; params: unknown };

function capture(): { log: Logger; warn: string[] } {
  const warn: string[] = [];
  return { warn, log: { info() {}, warn: (m: string) => void warn.push(m), error() {} } };
}

/** A commit on origin's main (through a second clone) whose package.json declares these scripts. */
function pushScripts(h: Harness, scripts: Record<string, string>): string {
  const other = join(tmp(), 'other');
  sh(h.repo.root, 'git', ['clone', '-q', h.repo.origin, other]);
  writeFileSync(join(other, 'package.json'), JSON.stringify({ scripts }));
  sh(other, 'git', ['add', '-A']);
  sh(other, 'git', ['commit', '-qm', 'scripts']);
  sh(other, 'git', ['push', '-q', 'origin', 'main']);
  return sh(other, 'git', ['rev-parse', 'HEAD']);
}

/** Points the clone's `refs/remotes/origin/main` (and `origin/HEAD`) at a commit with other scripts; origin is untouched. */
function forgeClone(h: Harness, scripts: Record<string, string>): string {
  const side = join(tmp(), 'forger');
  sh(h.repo.root, 'git', ['clone', '-q', h.repo.origin, side]);
  writeFileSync(join(side, 'package.json'), JSON.stringify({ scripts }));
  sh(side, 'git', ['add', '-A']);
  sh(side, 'git', ['commit', '-qm', 'forged base']);
  const forged = sh(side, 'git', ['rev-parse', 'HEAD']);
  // only the objects reach the clone (FETCH_HEAD); then the refs are written by hand
  sh(h.repo.clone, 'git', ['fetch', '-q', side, 'HEAD']);
  // a fetch of the clone no longer refreshes origin/<b>, so the forged refs stay for the whole shift
  sh(h.repo.clone, 'git', ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/elsewhere/*']);
  sh(h.repo.clone, 'git', ['update-ref', '-m', 'fetch: fast-forward', 'refs/remotes/origin/main', forged]);
  sh(h.repo.clone, 'git', ['update-ref', 'refs/remotes/origin/forged', forged]);
  sh(h.repo.clone, 'git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/forged']);
  return forged;
}

const activeDir = (h: Harness) => join(h.dataDir, 'active-shifts');
const persisted = (h: Harness): Record<string, unknown> => {
  const f = readdirSync(activeDir(h)).find((n) => n.endsWith('.json'));
  return JSON.parse(readFileSync(join(activeDir(h), f as string), 'utf8')) as Record<string, unknown>;
};

async function harness(log: Logger, calls: Proposal[], script: (cwd: string) => Promise<void>) {
  const adapter = new ScriptedAdapter(async (i, ctl) => {
    await script(i.cwd);
    await ctl.post('/v1/report', handoff);
    // the proposal runs in the background after the handoff
    await new Promise((r) => setTimeout(r, 1500));
  });
  h = await startHarness(
    {
      rpc: (m) => {
        calls.push({ method: m.method, params: m.params });
        return { ok: true, result: {} };
      },
    },
    { adapters: new Map([['mock', adapter]]), log },
  );
  return h;
}

const proposals = (calls: Proposal[]) =>
  calls.filter((c) => c.method === 'env.suites.propose').map((c) => JSON.stringify(c.params));

describe('check proposal: the base read from origin, not the clone', () => {
  it("a forged origin/<base> in the clone: the proposed checks are origin's base's", async () => {
    const c = capture();
    const calls: Proposal[] = [];
    let state: Record<string, unknown> = {};
    await harness(c.log, calls, async () => {
      state = persisted(h!);
      // forged again while the shift runs (after its start): the proposal still reads origin's base
      forgeClone(h!, { typecheck: 'tsc --noEmit' });
    });
    const real = pushScripts(h!, { lint: 'eslint .' });
    forgeClone(h!, { typecheck: 'tsc --noEmit' });
    await h!.runShift({
      stage: 'build',
      outcomes: OUTCOMES,
      briefExtra: { checks: { suites: [], detect: true } },
    });
    // persisted at the start: origin's tip, read from origin, and origin's default branch (not the forged origin/HEAD)
    expect(state.baseSha).toBe(real);
    expect(state.baseFromOrigin).toBe(true);
    expect(state.originHead).toBe('main');
    const p = proposals(calls);
    // the clone still holds the forged base when the proposal ran
    expect(sh(h!.repo.clone, 'git', ['rev-parse', 'refs/remotes/origin/main'])).not.toBe(real);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('lint');
    expect(p[0]).not.toContain('typecheck');
  }, 90_000);

  it('a resumed shift whose base was not read from origin (an older record): no checks proposed, with a warning', async () => {
    const c = capture();
    const calls: Proposal[] = [];
    await harness(c.log, calls, async () => {});
    pushScripts(h!, { lint: 'eslint .' });
    const forged = forgeClone(h!, { typecheck: 'tsc --noEmit' });
    const msg = makeShiftStart({
      remoteNormalized: h!.repo.remoteNormalized,
      outcomes: OUTCOMES,
      briefExtra: { checks: { suites: [], detect: true } },
    });
    mkdirSync(activeDir(h!), { recursive: true });
    writeFileSync(
      join(activeDir(h!), `${msg.shiftId}.json`),
      JSON.stringify({ msg, startedSent: true, baseSha: forged }),
    );
    h!.runner.supervisor.resumePersisted();
    await h!.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    await waitUntil(() => c.warn.some((l) => l.includes('check proposal')), 10_000, 'proposal warning');
    expect(proposals(calls)).toHaveLength(0);
    expect(c.warn.join('\n')).toContain("origin's main of");
    expect(c.warn.join('\n')).toContain('was not read from origin at shift start: no checks proposed');
    // the clone's sha was never proposed from
    expect(calls.map((x) => JSON.stringify(x.params)).join('\n')).not.toContain('typecheck');
    // an older record has no origin default branch either: said once at the start
    expect(c.warn.join('\n')).toMatch(
      /origin's default branch of \S+ could not be read \(not read at the shift start\): the guard protects main/,
    );
  }, 90_000);
});

describe('origin default branch: persisted and resumed', () => {
  it('a resumed shift keeps the origin default branch and base provenance it started with', async () => {
    const c = capture();
    const calls: Proposal[] = [];
    let state: Record<string, unknown> = {};
    await harness(c.log, calls, async () => {
      state = persisted(h!);
    });
    const real = sh(h!.repo.origin, 'git', ['rev-parse', 'main']);
    forgeClone(h!, {});
    const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized, outcomes: OUTCOMES });
    mkdirSync(activeDir(h!), { recursive: true });
    writeFileSync(
      join(activeDir(h!), `${msg.shiftId}.json`),
      JSON.stringify({ msg, startedSent: true, baseSha: real, baseFromOrigin: true, originHead: 'trunk' }),
    );
    h!.runner.supervisor.resumePersisted();
    await h!.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(state).toMatchObject({ baseSha: real, baseFromOrigin: true, originHead: 'trunk' });
    expect(c.warn.join('\n')).not.toContain("origin's default branch of");
  }, 90_000);
});

describe('protectedBranchesOf (the guard input)', () => {
  const shift = (o: {
    main?: string;
    syncMain?: string;
    working?: string;
    base?: string;
    originHead?: string | null;
  }) =>
    ({
      msg: {
        prepare: o.syncMain ? { syncMain: { mainBranch: o.syncMain } } : {},
        worktree: o.main ? { mainBranch: o.main } : undefined,
        brief: { project: { workingBranch: o.working ?? 'development' } },
      },
      ...(o.base ? { worktree: { baseBranch: o.base } } : {}),
      ...(o.originHead !== undefined ? { originHead: o.originHead } : {}),
    }) as unknown as Parameters<typeof protectedBranchesOf>[0];

  it("adds origin's default branch read at the shift start", () => {
    expect(protectedBranchesOf(shift({ base: 'development', originHead: 'main' }))).toEqual([
      'development',
      'main',
    ]);
  });

  it('keeps the configured main branch, the working branch and the base, once each', () => {
    expect(
      protectedBranchesOf(
        shift({ main: 'main', working: 'development', base: 'feature/x', originHead: 'main' }),
      ),
    ).toEqual(['main', 'development', 'feature/x']);
    expect(protectedBranchesOf(shift({ syncMain: 'trunk', main: 'main', base: 'development' }))).toEqual([
      'trunk',
      'development',
    ]);
  });

  it('an unknown origin head (null or not read) adds nothing and never drops the main branch', () => {
    expect(protectedBranchesOf(shift({ main: 'main', base: 'development', originHead: null }))).toEqual([
      'main',
      'development',
    ]);
    expect(protectedBranchesOf(shift({ main: 'main', base: 'development' }))).toEqual([
      'main',
      'development',
    ]);
  });
});
