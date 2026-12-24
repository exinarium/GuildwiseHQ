import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HousekeepingRunPayload, HygieneRepoSpec } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  appendHousekeepingAudit,
  attributeSweep,
  Housekeeping,
  localSweepAuditRecord,
} from '../src/devops/housekeeping.ts';
import { BranchLedger } from '../src/git/branch-ledger.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

cleanupTmp();

const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const RUN = '019e3f6a-7b1c-7a2d-8c3e-0123456789f1';
const CARD = '019e3f6a-7b1c-7a2d-8c3e-0123456789c1';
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

const repoSpec = (repo: TestRepo, over: Partial<HygieneRepoSpec> = {}): HygieneRepoSpec => ({
  repoId: U,
  projectId: U,
  projectKey: 'TOY',
  projectName: 'Toy',
  name: 'toy',
  localPath: repo.clone,
  remoteUrl: repo.origin,
  workingBranch: 'main',
  branchSource: 'repo',
  branchPrefix: 'guildwise/',
  finishedBranches: [],
  mainBranch: null,
  finishedCards: [],
  ...over,
});

const payload = (
  spec: HygieneRepoSpec,
  over: Partial<HousekeepingRunPayload> = {},
): HousekeepingRunPayload => ({
  runId: RUN,
  trigger: 'schedule',
  spec: { trigger: 'schedule', repos: [spec] },
  postAs: null,
  ...over,
});

function housekeeping(repo: TestRepo, worktrees: string, busy: string[] = []) {
  const auditFile = join(tmp(), 'logs', 'housekeeping.jsonl');
  const ledger = new BranchLedger(join(tmp(), 'card-branches.json'));
  const hk = new Housekeeping({
    busyPaths: () => busy,
    hygieneDeps: () => ({ ledger }),
    repoRoots: () => [repo.scanRoot],
    worktreeRoots: () => [worktrees],
    identity: async () => ({ name: 'Test', email: 'test@example.test' }),
    auditFile,
  });
  const audit = () =>
    readFileSync(auditFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { hk, audit, auditFile };
}

/** Another person's commit on origin's main (the clone is then behind). */
function pushFromElsewhere(repo: TestRepo, file: string, text: string) {
  const other = join(tmp(), 'other');
  sh(tmp(), 'git', ['clone', repo.origin, other]);
  writeFileSync(join(other, file), text);
  sh(other, 'git', ['add', '-A']);
  sh(other, 'git', ['commit', '-m', `elsewhere ${file}`]);
  sh(other, 'git', ['push', 'origin', 'HEAD:main']);
}

/** A finished card's worktree whose one commit is merged into main on origin. */
function finishedCardWorktree(repo: TestRepo, worktrees: string) {
  const path = join(worktrees, 'TOY-aaaaaaaa', 'TOY-1');
  mkdirSync(join(worktrees, 'TOY-aaaaaaaa'), { recursive: true });
  sh(repo.clone, 'git', ['worktree', 'add', '-b', 'guildwise/toy-1', path, 'main']);
  writeFileSync(join(path, 'card.txt'), 'card work\n');
  sh(path, 'git', ['add', '-A']);
  sh(path, 'git', ['commit', '-m', 'card work']);
  sh(repo.clone, 'git', ['merge', '--ff-only', 'guildwise/toy-1']);
  sh(repo.clone, 'git', ['push', 'origin', 'main']);
  return path;
}

describe('routine housekeeping (no DevOps shift)', () => {
  it('a scheduled run fast-forwards a working branch that is behind origin and writes an audit line', async () => {
    const repo = makeRepo();
    pushFromElsewhere(repo, 'other.txt', 'from elsewhere\n');
    const { hk, audit } = housekeeping(repo, join(tmp(), 'worktrees'));
    const r = await hk.run(payload(repoSpec(repo)));
    expect(r.error).toBeUndefined();
    expect(existsSync(join(repo.clone, 'other.txt'))).toBe(true);
    const line = audit()[0] as { runId: string; trigger: string; repos: { synced: string[] }[] };
    expect(line).toMatchObject({ runId: RUN, trigger: 'schedule' });
    expect(line.repos[0]?.synced.length).toBeGreaterThan(0);
  });

  it("removes a finished card's clean, merged worktree and branch after the card is finalized", async () => {
    const repo = makeRepo();
    const worktrees = join(tmp(), 'worktrees');
    const path = finishedCardWorktree(repo, worktrees);
    const { hk, audit } = housekeeping(repo, worktrees);
    const spec = repoSpec(repo, {
      finishedCards: [{ cardId: CARD, ref: 'TOY-1', branch: 'guildwise/toy-1' }],
    });
    const r = await hk.run(
      payload(spec, {
        trigger: 'card_finalized',
        cardId: CARD,
        spec: { trigger: 'card_finalized', repos: [spec] },
      }),
    );
    expect(r.report.repos[0]?.cleaned[0]).toMatchObject({
      branch: 'guildwise/toy-1',
      worktree: true,
      local: true,
    });
    expect(existsSync(path)).toBe(false);
    const line = audit()[0] as { cardId: string; repos: { removed: { branch: string }[] }[] };
    expect(line.cardId).toBe(CARD);
    expect(line.repos[0]?.removed[0]?.branch).toBe('guildwise/toy-1');
  });

  it('keeps a finished card worktree a shift holds, and says so in the skips and the audit', async () => {
    const repo = makeRepo();
    const worktrees = join(tmp(), 'worktrees');
    const path = finishedCardWorktree(repo, worktrees);
    const { hk, audit } = housekeeping(repo, worktrees, [path]);
    const spec = repoSpec(repo, {
      finishedCards: [{ cardId: CARD, ref: 'TOY-1', branch: 'guildwise/toy-1' }],
    });
    const r = await hk.run(payload(spec));
    expect(existsSync(path)).toBe(true);
    expect(r.report.repos[0]?.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'worktree', rule: 'held_by_shift', cardId: CARD }),
      ]),
    );
    const line = audit()[0] as { repos: { skipped: { rule: string }[] }[] };
    expect(line.repos[0]?.skipped.map((s) => s.rule)).toContain('held_by_shift');
  });

  it('keeps a finished card worktree with unsaved work: a skip that needs a person, nothing forced', async () => {
    const repo = makeRepo();
    const worktrees = join(tmp(), 'worktrees');
    const path = finishedCardWorktree(repo, worktrees);
    writeFileSync(join(path, 'unsaved.txt'), 'not committed');
    const { hk } = housekeeping(repo, worktrees);
    const spec = repoSpec(repo, {
      finishedCards: [{ cardId: CARD, ref: 'TOY-1', branch: 'guildwise/toy-1' }],
    });
    const r = await hk.run(payload(spec));
    expect(existsSync(join(path, 'unsaved.txt'))).toBe(true);
    expect(r.report.repos[0]?.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: 'uncommitted', needsPerson: true, branch: 'guildwise/toy-1', path }),
      ]),
    );
  });

  it('a working branch whose update conflicts is not forced: a sync_conflict skip that needs a person', async () => {
    const repo = makeRepo();
    pushFromElsewhere(repo, 'README.md', '# theirs\n');
    writeFileSync(join(repo.clone, 'README.md'), '# ours\n');
    sh(repo.clone, 'git', ['commit', '-am', 'ours']);
    const before = sh(repo.clone, 'git', ['rev-parse', 'main']);
    const { hk } = housekeeping(repo, join(tmp(), 'worktrees'));
    const r = await hk.run(payload(repoSpec(repo)));
    expect(r.report.repos[0]?.problem?.kind).toBe('conflict');
    expect(r.report.repos[0]?.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'sync', rule: 'sync_conflict', needsPerson: true }),
      ]),
    );
    expect(sh(repo.clone, 'git', ['rev-parse', 'main'])).toBe(before);
  });

  it('a run that throws still writes an audit line with the error', async () => {
    const repo = makeRepo();
    const auditFile = join(tmp(), 'logs', 'housekeeping.jsonl');
    const hk = new Housekeeping({
      busyPaths: () => {
        throw new Error(`boom in ${process.env.HOME ?? '/home'}/secret-place`);
      },
      hygieneDeps: () => ({}),
      repoRoots: () => [repo.scanRoot],
      worktreeRoots: () => [],
      identity: async () => null,
      auditFile,
    });
    const r = await hk.run(payload(repoSpec(repo)));
    expect(r.error).toContain('boom');
    const line = JSON.parse(readFileSync(auditFile, 'utf8').trim()) as { error: string };
    expect(line.error).toContain('boom');
  });

  it('runs one at a time in the order asked, even with three different runs; a same-kind ask joins the waiting one', async () => {
    const repo = makeRepo();
    let active = 0;
    let most = 0;
    const started: number[] = [];
    let n = 0;
    const hk = new Housekeeping({
      // Each run is in here for a while; two runs at once would both be inside together.
      identity: async () => {
        started.push(++n);
        active++;
        most = Math.max(most, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return null;
      },
      busyPaths: () => {
        throw new Error('stop here');
      },
      hygieneDeps: () => ({}),
      repoRoots: () => [repo.scanRoot],
      worktreeRoots: () => [],
      auditFile: join(tmp(), 'logs', 'housekeeping.jsonl'),
    });
    const spec = repoSpec(repo);
    const id = (c: string) => `019e3f6a-7b1c-7a2d-8c3e-0123456789${c}`;
    const finished: string[] = [];
    const ask = (runId: string, over: Partial<HousekeepingRunPayload>) =>
      hk.run(payload(spec, { runId, ...over })).then((r) => {
        finished.push(r.runId);
        return r;
      });
    const all = await Promise.all([
      ask(id('a1'), { trigger: 'schedule' }),
      ask(id('a2'), { trigger: 'card_finalized', cardId: CARD }),
      ask(id('a3'), { trigger: 'card_finalized', cardId: id('c9') }),
      ask(id('a4'), { trigger: 'card_finalized', cardId: CARD }),
    ]);
    expect(most).toBe(1);
    // Three runs (the fourth joined the waiting run for the same card), started and finished in the order asked.
    expect(started).toEqual([1, 2, 3]);
    expect(all.map((r) => r.runId)).toEqual([id('a1'), id('a2'), id('a3'), id('a4')]);
    expect(all[3]?.cardId).toBe(CARD);
    expect(finished.filter((r) => r !== id('a4'))).toEqual([id('a1'), id('a2'), id('a3')]);
    // Idle again: the next run starts at once.
    await hk.run(payload(spec, { runId: id('a5') }));
    expect(started).toEqual([1, 2, 3, 4]);
  });

  it('the audit file is masked, private and rotated', async () => {
    const file = join(tmp(), 'logs', 'h.jsonl');
    await appendHousekeepingAudit(file, { detail: 'token ghp_0123456789abcdefghijklmnopqrstuvwxyzAB' }, 10);
    expect(readFileSync(file, 'utf8')).not.toContain('ghp_0123456789abcdefghijklmnopqrstuvwxyzAB');
    await appendHousekeepingAudit(file, { n: 2 }, 10);
    expect(existsSync(`${file}.1`)).toBe(true);
  });
});

describe('routine housekeeping: what is reported, and to which repository', () => {
  it("a cancelled card's unmerged branch with unsaved work in its worktree: kept, and a skip naming card, branch and reason", async () => {
    const repo = makeRepo();
    const worktrees = join(tmp(), 'worktrees');
    const path = join(worktrees, 'TOY-aaaaaaaa', 'TOY-2');
    mkdirSync(join(worktrees, 'TOY-aaaaaaaa'), { recursive: true });
    sh(repo.clone, 'git', ['worktree', 'add', '-b', 'guildwise/toy-2', path, 'main']);
    writeFileSync(join(path, 'local.txt'), 'only here\n');
    sh(path, 'git', ['add', '-A']);
    sh(path, 'git', ['commit', '-m', 'local only']);
    const { hk, audit } = housekeeping(repo, worktrees);
    const spec = repoSpec(repo, {
      finishedCards: [{ cardId: CARD, ref: 'TOY-2', branch: 'guildwise/toy-2' }],
    });
    const r = await hk.run(
      payload(spec, {
        trigger: 'card_finalized',
        cardId: CARD,
        spec: { trigger: 'card_finalized', repos: [spec] },
      }),
    );
    expect(existsSync(join(path, 'local.txt'))).toBe(true);
    expect(r.report.repos[0]?.skipped).toEqual([
      expect.objectContaining({
        kind: 'worktree',
        cardId: CARD,
        ref: 'TOY-2',
        branch: 'guildwise/toy-2',
        rule: 'unpushed',
        needsPerson: true,
      }),
    ]);
    const line = audit()[0] as { repos: { skipped: { rule: string }[] }[] };
    expect(line.repos[0]?.skipped.map((s) => s.rule)).toEqual(['unpushed']);
  });

  it("names the repository of the sweep's worktrees by their clone and drops a refusal the cleanup already reported", () => {
    const repo = makeRepo();
    const wt = join(tmp(), 'worktrees', 'TOY-aaaaaaaa', 'TOY-3');
    const out = attributeSweep(
      {
        scanned: 3,
        kept: 0,
        removed: ['/w/TOY-4'],
        removedWorktrees: [{ path: '/w/TOY-4', repoPath: repo.clone }],
        dirty: [],
        refused: [
          {
            kind: 'worktree',
            path: wt,
            repoPath: repo.clone,
            rule: 'uncommitted',
            detail: 'x',
            needsPerson: true,
          },
          {
            kind: 'worktree',
            path: '/w/TOY-5',
            repoPath: repo.clone,
            rule: 'unpushed',
            detail: 'y',
            needsPerson: true,
          },
          {
            kind: 'worktree',
            path: '/w/TOY-6',
            repoPath: '/elsewhere',
            rule: 'unpushed',
            detail: 'z',
            needsPerson: true,
          },
        ],
        emptyDirsRemoved: [],
        pruned: 0,
      },
      [{ repoId: U, localPath: repo.clone }],
      {
        repos: [
          {
            repoId: U,
            skipped: [{ kind: 'worktree', path: wt, rule: 'uncommitted', detail: 'x', needsPerson: true }],
          },
        ],
      } as never,
    );
    expect(out.refused?.map((s) => [s.path, s.repoId])).toEqual([
      ['/w/TOY-5', U],
      ['/w/TOY-6', undefined],
    ]);
    expect(out.removedWorktrees?.[0]?.repoId).toBe(U);
  });

  it('the local sweep (start-up and timer) writes an audit line with trigger local_sweep', async () => {
    const file = join(tmp(), 'logs', 'housekeeping.jsonl');
    const rec = localSweepAuditRecord(
      {
        scanned: 1,
        kept: 0,
        removed: ['/w/TOY-7'],
        removedWorktrees: [{ path: '/w/TOY-7', repoPath: '/c' }],
        dirty: [],
        refused: [
          { kind: 'worktree', path: '/w/TOY-8', rule: 'uncommitted', detail: 'd', needsPerson: true },
        ],
        emptyDirsRemoved: [],
        pruned: 1,
      },
      new Date('2026-12-24T08:00:00Z'),
      new Date('2026-12-24T08:00:01Z'),
    );
    await appendHousekeepingAudit(file, rec);
    const line = JSON.parse(readFileSync(file, 'utf8').trim()) as {
      trigger: string;
      sweep: { removed: string[]; refused: { rule: string }[] };
    };
    expect(line.trigger).toBe('local_sweep');
    expect(line.sweep.removed).toEqual(['/w/TOY-7']);
    expect(line.sweep.refused[0]?.rule).toBe('uncommitted');
    expect(localSweepAuditRecord(null, new Date(), new Date(), 'boom')).toMatchObject({
      trigger: 'local_sweep',
      error: 'boom',
    });
  });
});
