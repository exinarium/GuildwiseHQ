import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { ConflictRecords, setConflictRecords } from '../src/git/conflict-record.ts';
import { recordTip } from '../src/git/pushable-tips.ts';
import { RebaseConflictError, rebaseOntoBase } from '../src/git/rebase.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import type { RunnerOptions } from '../src/runner.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * A DevOps conflict request works in a runner-made scratch clone (a full copy of the repository) in
 * `devops/<requestId>/clone`. Every ending of the shift removes the clone and keeps the request folder; a conflict
 * shift without disk room for the clone is refused before it is made.
 */

cleanupTmp();
const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const CARD = 'guildwise/toy-1-fix';
const saved: Record<string, string | undefined> = {};
const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const rev = (dir: string, ref = 'HEAD') => sh(dir, 'git', ['rev-parse', ref]);

function theirs(repo: TestRepo, file: string, text: string) {
  const other = join(tmp(), 'other');
  sh(repo.root, 'git', ['clone', repo.origin, other]);
  writeFileSync(join(other, file), text);
  sh(other, 'git', ['add', '-A']);
  sh(other, 'git', ['commit', '-m', `theirs ${file}`]);
  sh(other, 'git', ['push', 'origin', 'main']);
}

/** A scripted runtime that builds the box (like Claude Code with bubblewrap present). */
class BoxScripted extends ScriptedAdapter {
  boxMissing(): string | null {
    return null;
  }
}

type Script = (input: ShiftStartInput, ctl: Ctl) => Promise<unknown>;

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  setConflictRecords(null);
});

/** A card branch with a real, recorded conflict, a runner around `script`, and the conflict request message. */
async function setup(script: Script, runnerOpts: Partial<RunnerOptions> = {}) {
  setConflictRecords(new ConflictRecords(join(tmp(), 'conflicts.json')));
  const repo = makeRepo();
  const adapter = new BoxScripted(script);
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]), ...runnerOpts }, repo);
  const wt = join(tmp(), 'card-wt');
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: U,
      remoteUrlNormalized: repo.remoteNormalized,
      baseBranch: 'main',
      branchName: CARD,
    },
    defaultPath: wt,
  });
  writeFileSync(join(wt, 'README.md'), '# toy (card)\n');
  sh(wt, 'git', ['commit', '-am', 'card change']);
  await recordTip(wt, `refs/heads/${CARD}`, rev(wt), 'shift-end');
  theirs(repo, 'README.md', '# toy (main)\n');
  await expect(rebaseOntoBase(wt, 'main', { name: 'Toy Dev', email: 'dev@toy.test' })).rejects.toBeInstanceOf(
    RebaseConflictError,
  );
  const base = makeDevopsStart({ summary: 'resolve the conflict' }) as Record<string, any>;
  const msg: Record<string, any> = {
    ...base,
    orgId: '0190a000-0000-7000-8000-000000000001',
    devops: {
      ...base.devops,
      card: { ref: 'TOY-1', title: 'Fix', remoteUrlNormalized: repo.remoteNormalized },
      conflictCard: { ref: 'TOY-1', branch: CARD },
    },
  };
  const requestDir = join(h.dataDir, 'agents', msg.agent.agentId, 'devops', msg.devops.requestId);
  return { repo, head: rev(wt), msg, adapter, harness: h, requestDir };
}

async function runToEnd(harness: Harness, msg: Record<string, any>) {
  harness.server.send('shift.start', msg);
  await harness.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 90_000);
  await harness.runner.supervisor.whenSettled(msg.shiftId);
}

/** DevOps resolves the real conflict in the scratch clone. */
function resolveIn(clone: string) {
  sh(clone, 'git', ['checkout', '-q', '-b', 'conflict/TOY-1-a1']);
  try {
    sh(clone, 'git', ['merge', 'refs/remotes/origin/main']);
  } catch {
    /* the conflict */
  }
  writeFileSync(join(clone, 'README.md'), '# toy (card and main)\n');
  sh(clone, 'git', ['add', '-A']);
  sh(clone, 'git', ['commit', '--no-edit']);
}

const report = (ctl: Ctl, summary: string) =>
  ctl.post('/v1/report', {
    report: { kind: 'outcome', outcomeId: 'devops_done', note: summary, data: { summary, commands: [] } },
  });

const untilAborted = (ctl: Ctl) =>
  new Promise<void>((r) => {
    if (ctl.signal.aborted) r();
    else ctl.signal.addEventListener('abort', () => r(), { once: true });
  });

const logged = (harness: Harness): string[] => {
  const out: string[] = [];
  const log = (harness.runner as unknown as { log: Record<string, (...a: unknown[]) => void> }).log;
  for (const level of ['info', 'warn'] as const) {
    const orig = log[level]!.bind(log);
    log[level] = (...a: unknown[]) => {
      out.push(a.map(String).join(' '));
      orig(...a);
    };
  }
  return out;
};

const expectCloneGone = (requestDir: string) => {
  expect(existsSync(requestDir)).toBe(true);
  expect(existsSync(join(requestDir, 'clone'))).toBe(false);
  expect(readdirSync(requestDir).filter((n) => n.startsWith('clone'))).toEqual([]);
};

describe('GWP-158: the scratch clone goes at the end of every shift; the request folder stays', () => {
  it('success: the resolution is applied first, then the clone is removed and the removal is logged', async () => {
    let tip = '';
    let sawClone = false;
    const s = await setup(async (input, ctl) => {
      const clone = join(input.cwd, 'clone');
      sawClone = existsSync(join(clone, '.git'));
      resolveIn(clone);
      tip = rev(clone);
      await report(ctl, 'Resolved: kept both headings');
    });
    const lines = logged(s.harness);
    await runToEnd(s.harness, s.msg);
    expect(sawClone).toBe(true);
    // the clone was read before it went: the card branch is on the resolution
    expect(rev(s.repo.clone, `refs/heads/${CARD}`)).toBe(tip);
    expectCloneGone(s.requestDir);
    expect(lines.join('\n')).toMatch(
      new RegExp(
        `devops clean-up: shift \\S+ agent \\S+ request ${s.msg.devops.requestId}: removed the scratch clone \\(\\d+ MB\\)`,
      ),
    );
  }, 120_000);

  it('failure: a request that could not be resolved leaves the branch alone and the clone goes', async () => {
    const s = await setup(async (_input, ctl) => {
      await report(ctl, 'Failed: the conflict needs a person');
    });
    await runToEnd(s.harness, s.msg);
    expect(rev(s.repo.clone, `refs/heads/${CARD}`)).toBe(s.head);
    expectCloneGone(s.requestDir);
  }, 120_000);

  it('adapter crash: the session throws and the clone still goes', async () => {
    const s = await setup(async () => {
      throw new Error('the runtime crashed');
    });
    await runToEnd(s.harness, s.msg);
    expectCloneGone(s.requestDir);
  }, 120_000);

  it('cancel: a stop from the server ends the shift and the clone goes', async () => {
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const s = await setup(async (_input, ctl) => {
      started();
      await untilAborted(ctl);
    });
    s.harness.server.send('shift.start', s.msg);
    await running;
    expect(existsSync(join(s.requestDir, 'clone', '.git'))).toBe(true);
    s.harness.server.send('shift.stop', { shiftId: s.msg.shiftId, reason: 'card_cancelled' });
    await s.harness.server.waitFor('shift.ended', (m) => m.shiftId === s.msg.shiftId, 60_000);
    await s.harness.runner.supervisor.whenSettled(s.msg.shiftId);
    expectCloneGone(s.requestDir);
  }, 120_000);

  it('timeout: a shift over its time limit is killed and the clone goes', async () => {
    const s = await setup((_input, ctl) => untilAborted(ctl), { maxShiftMsOverride: 2500 });
    await runToEnd(s.harness, s.msg);
    expectCloneGone(s.requestDir);
  }, 120_000);

  it('idle stop: a silent session is stopped and the clone goes', async () => {
    const s = await setup((_input, ctl) => untilAborted(ctl), {
      supervisorOverrides: { idle: { turnMs: 300, doneMs: 300, graceMs: 300, checkMs: 50 } },
    });
    await runToEnd(s.harness, s.msg);
    expectCloneGone(s.requestDir);
  }, 120_000);

  it('a later shift of the same request finds its folder, makes a fresh clone, and the folder still marks the request as seen', async () => {
    const marks: string[] = [];
    const s = await setup(async (input, ctl) => {
      const clone = join(input.cwd, 'clone');
      expect(existsSync(join(clone, '.git'))).toBe(true);
      // a note DevOps keeps in its request folder survives into the next shift
      if (existsSync(join(input.cwd, 'note.txt'))) marks.push('note');
      writeFileSync(join(input.cwd, 'note.txt'), 'x');
      writeFileSync(join(clone, 'marker'), String(marks.length));
      marks.push(`clone ${existsSync(join(clone, 'stale')) ? 'stale' : 'fresh'}`);
      writeFileSync(join(clone, 'stale'), '');
      await report(ctl, 'Failed: try again');
    });
    await runToEnd(s.harness, s.msg);
    expectCloneGone(s.requestDir);
    // the "seen" marker: the cross-request check's exclusive mkdir still fails on the kept folder
    expect(() => mkdirSync(s.requestDir)).toThrow(/EEXIST/);
    const again = { ...s.msg, shiftId: (makeDevopsStart({}) as Record<string, any>).shiftId };
    await runToEnd(s.harness, again);
    expect(marks).toEqual(['clone fresh', 'note', 'clone fresh']);
    expectCloneGone(s.requestDir);
  }, 180_000);
});

describe('GWP-158: free space for the scratch clone', () => {
  it('a conflict shift without room is refused before cloning, with free and needed space; nothing of clone/ is left', async () => {
    let ran = false;
    const s = await setup(
      async () => {
        ran = true;
      },
      { supervisorOverrides: { diskFree: () => 10 * 1024 * 1024 } },
    );
    s.harness.server.send('shift.start', s.msg);
    const rej = await s.harness.server.waitFor('shift.rejected', (m) => m.shiftId === s.msg.shiftId, 60_000);
    await s.harness.runner.supervisor.whenSettled(s.msg.shiftId);
    expect(rej.reason).toBe('worktree_failed');
    expect(String(rej.detail)).toMatch(
      /^disk_full: a scratch clone for this conflict needs about .+ but only 10 MB is free\. Free disk space/,
    );
    expect(ran).toBe(false);
    expect(existsSync(join(s.requestDir, 'clone'))).toBe(false);
  }, 120_000);

  it('a DevOps request that makes no clone still starts on a low disk', async () => {
    let ran = false;
    const adapter = new BoxScripted(async (_input, ctl) => {
      ran = true;
      await report(ctl, 'Done: nothing to do');
    });
    h = await startHarness(
      {},
      { adapters: new Map([['mock', adapter]]), supervisorOverrides: { diskFree: () => 10 * 1024 * 1024 } },
    );
    const msg = makeDevopsStart({ summary: 'tidy up the disk' }) as Record<string, any>;
    await runToEnd(h, msg);
    expect(ran).toBe(true);
    expect(h.server.of('shift.rejected').filter((m) => m.shiftId === msg.shiftId)).toEqual([]);
  }, 120_000);
});
