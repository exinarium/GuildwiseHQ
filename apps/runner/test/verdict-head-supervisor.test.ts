import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dropTip, latestTip, recordTip, type TipStore, tipStore } from '../src/git/pushable-tips.ts';
import type { ShiftOptions, Stage } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';

/**
 * A reviewer's or tester's report is bound to the runner's record of the card branch tip, never to the worktree HEAD:
 * a tip that moved or cannot be confirmed refuses the report in the runner and nothing reaches the server.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.stop();
  h = undefined;
});

type Post = { status: number; json: Record<string, any> };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const write = (root: string, rel: string, content: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), content);
};

/** A commit on top of `parent` that changes `rel`, made without touching the worktree, its index or any ref. */
function looseCommit(cwd: string, parent: string, rel: string, text: string): string {
  const env = { ...process.env, GIT_INDEX_FILE: join(tmp('idx-'), 'index') };
  const run = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
  const file = join(tmp('blob-'), 'f');
  writeFileSync(file, text);
  run('read-tree', parent);
  const blob = run('hash-object', '-w', file);
  run('update-index', '--add', '--cacheinfo', `100644,${blob},${rel}`);
  return run('commit-tree', run('write-tree'), '-p', parent, '-m', `moved ${rel}`);
}

const REVIEW_DATA = {
  score: 5,
  risk: 'low',
  riskAnalysis: 'small change',
  checklist: { items: [{ kind: 'acceptance', text: 'c', class: 'required', verdict: 'met', reason: 'ok' }] },
};

type Script = (x: { cwd: string; ref: string; ctl: Ctl; startSha: string }) => Promise<void>;

/** A build shift commits `one` and `two` (`first` is the commit of `one`), then `script` runs as a `stage` shift. */
async function afterBuild(
  stage: Stage,
  script: Script,
  o: {
    prepare?: (first: string) => Record<string, unknown>;
    roleKey?: string;
    customRole?: ShiftOptions['customRole'];
    outcomes?: ShiftOptions['outcomes'];
  } = {},
) {
  const repo = makeRepo();
  let shift = 0;
  const seen: { cwd?: string; first?: string } = {};
  const adapter = new ScriptedAdapter(async (i, ctl) => {
    shift++;
    seen.cwd = i.cwd;
    if (shift === 1) {
      for (const n of ['one', 'two']) {
        write(i.cwd, `src/${n}.ts`, `${n}\n`);
        git(i.cwd, 'add', '-A');
        git(i.cwd, 'commit', '-qm', n);
        if (n === 'one') seen.first = git(i.cwd, 'rev-parse', 'HEAD');
      }
      return;
    }
    const ref = `refs/heads/${git(i.cwd, 'branch', '--show-current')}`;
    await script({ cwd: i.cwd, ref, ctl, startSha: git(i.cwd, 'rev-parse', ref) });
  });
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
  await h.runShift({ stage: 'build', e2eGlobs: ['e2e/**'] });
  const cwd = seen.cwd as string;
  const first = seen.first as string;
  const branch = git(cwd, 'branch', '--show-current');
  const startSha = git(cwd, 'rev-parse', `refs/heads/${branch}`);
  const run = await h.runShift({
    stage,
    e2eGlobs: ['e2e/**'],
    ...(o.prepare ? { prepare: o.prepare(first) } : {}),
    ...(o.roleKey ? { roleKey: o.roleKey } : {}),
    ...(o.customRole ? { customRole: o.customRole } : {}),
    ...(o.outcomes ? { outcomes: o.outcomes } : {}),
  });
  const hh = h;
  const outcomes = () =>
    hh.server
      .of('shift.report')
      .filter((r) => r.shiftId === run.shiftId && (r.report as { kind: string }).kind === 'outcome');
  const started = hh.server.of('shift.started').find((m) => m.shiftId === run.shiftId);
  return { cwd, branch, startSha, first, outcomes, started, ...run };
}

describe('reviewer verdicts are bound to the recorded card branch tip', () => {
  it('T6: an approval carries headSha = the recorded tip (the start), not a later worktree commit', async () => {
    const seen: { post?: Post; local?: string } = {};
    const out = await afterBuild('review', async ({ cwd, ctl }) => {
      // a local commit the runner never recorded (the guard is told the worktree HEAD only, not the branch)
      write(cwd, 'notes.txt', 'n\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', 'local');
      seen.local = git(cwd, 'rev-parse', 'HEAD');
      git(cwd, 'reset', '-q', '--keep', 'HEAD~1');
      seen.post = (await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: REVIEW_DATA },
      })) as Post;
    });
    expect(seen.post?.json.accepted).toBe(true);
    const sent = out.outcomes();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.headSha).toBe(out.startSha);
    expect(sent[0]?.headSha).not.toBe(seen.local);
  }, 120_000);

  it('T7: the card branch record moved from A to B during the review: refused naming A and B, nothing sent', async () => {
    const seen: { post?: Post; b?: string } = {};
    const out = await afterBuild('review', async ({ cwd, ref, ctl, startSha }) => {
      seen.b = looseCommit(cwd, startSha, 'src/moved.ts', 'moved\n');
      await recordTip(cwd, ref, seen.b, 'conflict-ff');
      seen.post = (await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: REVIEW_DATA },
      })) as Post;
    });
    expect(seen.post?.json.accepted).toBe(false);
    const error = String(seen.post?.json.error);
    expect(error).toContain('the card branch moved during the review');
    expect(error).toContain(out.startSha.slice(0, 10));
    expect(error).toContain((seen.b as string).slice(0, 10));
    expect(error).toContain('src/moved.ts');
    expect(out.outcomes()).toEqual([]);
  }, 120_000);

  it('T8: no record of the card branch: the review is refused, no head is guessed, nothing sent', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild('review', async ({ cwd, ref, ctl }) => {
      await dropTip(cwd, ref);
      seen.post = (await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'changes', note: 'fix it', data: REVIEW_DATA },
      })) as Post;
    });
    expect(seen.post?.json.accepted).toBe(false);
    expect(String(seen.post?.json.error)).toContain('the card branch tip could not be confirmed');
    expect(out.outcomes()).toEqual([]);
  }, 120_000);

  it('T6b: a pre-reviewer approval carries headSha = the recorded tip too', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'review',
      async ({ ctl }) => {
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: REVIEW_DATA },
        })) as Post;
      },
      { roleKey: 'pre_reviewer' },
    );
    expect(seen.post?.json.accepted).toBe(true);
    const sent = out.outcomes();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.headSha).toBe(out.startSha);
  }, 120_000);

  it('T8b: a pre-reviewer with no record of the card branch: refused, no head guessed, nothing sent', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'review',
      async ({ cwd, ref, ctl }) => {
        await dropTip(cwd, ref);
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'changes', note: 'fix it', data: REVIEW_DATA },
        })) as Post;
      },
      { roleKey: 'pre_reviewer' },
    );
    expect(seen.post?.json.accepted).toBe(false);
    expect(String(seen.post?.json.error)).toContain('the card branch tip could not be confirmed');
    expect(out.outcomes()).toEqual([]);
  }, 120_000);

  it('T9: shift start reports the verdict diff from an earlier verdict commit to the start (none from the start)', async () => {
    const out = await afterBuild('review', async () => {}, {
      prepare: (first) => ({ verdictDiffFrom: [first] }),
    });
    expect(out.started?.verdictDiffs).toEqual([{ from: out.first, to: out.startSha, paths: ['src/two.ts'] }]);
    const same = await afterBuild('review', async () => {}, {
      prepare: () => ({ verdictDiffFrom: [] }),
    });
    expect(same.started?.verdictDiffs ?? []).toEqual([]);
  }, 180_000);
});

describe('tester verdicts are bound to the commit the runner checked and recorded', () => {
  it('T10: a tester spec commit is recorded as the verdict tip and reported as headSha', async () => {
    const seen: { post?: Post; c?: string; rec?: Awaited<ReturnType<typeof latestTip>> } = {};
    const out = await afterBuild('test', async ({ cwd, ref, ctl }) => {
      write(cwd, 'e2e/a.spec.ts', 'spec\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', 'spec');
      seen.c = git(cwd, 'rev-parse', 'HEAD');
      seen.post = (await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'pass', note: 'ok', data: { summary: 'green' } },
      })) as Post;
      seen.rec = await latestTip(cwd, ref);
    });
    expect(seen.post?.json.accepted).toBe(true);
    expect(seen.rec).toMatchObject({ sha: seen.c, how: 'verdict' });
    const sent = out.outcomes();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.headSha).toBe(seen.c);
    expect(sent[0]?.headSha).not.toBe(out.startSha);
  }, 120_000);

  it('T11: a tester commit the runner could not record is never reported: refused, nothing sent', async () => {
    const seen: { post?: Post; c?: string } = {};
    const out = await afterBuild('test', async ({ cwd, ctl }) => {
      const store = tipStore() as TipStore;
      const real = store.record.bind(store);
      vi.spyOn(store, 'record').mockImplementation((repo, r, sha, how, pushed) => {
        if (how === 'verdict') throw new Error('disk full');
        real(repo, r, sha, how, pushed);
      });
      write(cwd, 'e2e/a.spec.ts', 'spec\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', 'spec');
      seen.c = git(cwd, 'rev-parse', 'HEAD');
      seen.post = (await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'pass', note: 'ok', data: { summary: 'green' } },
      })) as Post;
    });
    expect(seen.post?.json.accepted).toBe(false);
    const error = String(seen.post?.json.error);
    expect(error).toContain('no verdict was sent');
    // the runner's record (the start), not the worktree's commit, is where the branch is
    expect(error).toContain(`it is at ${out.startSha.slice(0, 10)}`);
    expect(error).not.toContain(`it is at ${(seen.c as string).slice(0, 10)}`);
    expect(out.outcomes()).toEqual([]);
  }, 120_000);

  it('T11b: the card branch record moved during the test: the failure report is refused as moved', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild('test', async ({ cwd, ref, ctl, startSha }) => {
      await recordTip(cwd, ref, looseCommit(cwd, startSha, 'src/moved.ts', 'x\n'), 'rebased');
      seen.post = (await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'fail', note: 'red', data: { summary: 'red' } },
      })) as Post;
    });
    expect(seen.post?.json.accepted).toBe(false);
    expect(String(seen.post?.json.error)).toContain('the card branch moved during the test');
    expect(out.outcomes()).toEqual([]);
  }, 120_000);
});

describe('other roles get no worktree head', () => {
  it('T12: a builder failure outcome carries no headSha (the worktree fallback is gone)', async () => {
    const seen: { post?: Post } = {};
    const adapter = new ScriptedAdapter(async (i, ctl) => {
      write(i.cwd, 'src/three.ts', 'three\n');
      git(i.cwd, 'add', '-A');
      git(i.cwd, 'commit', '-qm', 'three');
      seen.post = (await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'stuck', note: 'blocked on a decision', data: {} },
      })) as Post;
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, makeRepo());
    const run = await h.runShift({
      stage: 'build',
      outcomes: [
        { id: 'handoff', label: 'Hand off for review', kind: 'success', data: 'diffStats' },
        { id: 'stuck', label: 'Stuck', kind: 'failure', data: 'none' },
      ],
    });
    expect(seen.post?.json.accepted).toBe(true);
    const sent = h.server
      .of('shift.report')
      .filter((r) => r.shiftId === run.shiftId && (r.report as { kind: string }).kind === 'outcome');
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('headSha');
  }, 120_000);
});

/** The outcomes a current server sends: each names the verdict it is (`verdictKindOf`), or null. */
const REVIEW_OUTCOMES: NonNullable<ShiftOptions['outcomes']> = [
  { id: 'approve', label: 'Approve', kind: 'success', data: 'review', verdict: 'review' },
  { id: 'changes', label: 'Request changes', kind: 'failure', data: 'review', verdict: 'review' },
];
const TEST_OUTCOMES: NonNullable<ShiftOptions['outcomes']> = [
  { id: 'pass', label: 'Pass', kind: 'success', data: 'testEvidence', verdict: 'test' },
  { id: 'fail', label: 'Fail', kind: 'failure', data: 'testEvidence', verdict: 'test' },
];
const SECURITY_REVIEWER = { key: 'security_reviewer', mayCommit: false };
const QA_RUNNER = { key: 'qa_runner', mayCommit: true };

describe('custom roles: verdicts are bound by the stage and outcome, not by the role key', () => {
  it('C1: a custom role on a review stage: the approval carries headSha = the recorded tip', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'review',
      async ({ ctl }) => {
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: REVIEW_DATA },
        })) as Post;
      },
      { customRole: SECURITY_REVIEWER, outcomes: REVIEW_OUTCOMES },
    );
    expect(seen.post?.json.accepted).toBe(true);
    const sent = out.outcomes();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.headSha).toBe(out.startSha);
  }, 120_000);

  it('C1b: an older server (no verdict on the outcomes): a custom role on a review stage is bound by the stage id', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'review',
      async ({ ctl }) => {
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'changes', note: 'fix it', data: REVIEW_DATA },
        })) as Post;
      },
      { customRole: SECURITY_REVIEWER },
    );
    expect(seen.post?.json.accepted).toBe(true);
    expect(out.outcomes()[0]?.headSha).toBe(out.startSha);
  }, 120_000);

  it('C2: a custom role that may commit on a test stage: its spec commit is recorded and reported as headSha', async () => {
    const seen: { post?: Post; c?: string; rec?: Awaited<ReturnType<typeof latestTip>> } = {};
    const out = await afterBuild(
      'test',
      async ({ cwd, ref, ctl }) => {
        write(cwd, 'e2e/a.spec.ts', 'spec\n');
        git(cwd, 'add', '-A');
        git(cwd, 'commit', '-qm', 'spec');
        seen.c = git(cwd, 'rev-parse', 'HEAD');
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'pass', note: 'ok', data: { summary: 'green' } },
        })) as Post;
        seen.rec = await latestTip(cwd, ref);
      },
      { customRole: QA_RUNNER, outcomes: TEST_OUTCOMES },
    );
    expect(seen.post?.json.accepted).toBe(true);
    expect(seen.rec).toMatchObject({ sha: seen.c, how: 'verdict' });
    const sent = out.outcomes();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.headSha).toBe(seen.c);
  }, 120_000);

  it('C2b: a custom role that may not commit on a test stage: the verdict is bound to the start commit', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'test',
      async ({ ctl }) => {
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'pass', note: 'ok', data: { summary: 'green' } },
        })) as Post;
      },
      { customRole: { key: 'qa_reader', mayCommit: false }, outcomes: TEST_OUTCOMES },
    );
    expect(seen.post?.json.accepted).toBe(true);
    expect(out.outcomes()[0]?.headSha).toBe(out.startSha);
  }, 120_000);

  it('C3: the card branch moved during a custom review: refused as moved, nothing sent', async () => {
    const seen: { post?: Post; b?: string } = {};
    const out = await afterBuild(
      'review',
      async ({ cwd, ref, ctl, startSha }) => {
        seen.b = looseCommit(cwd, startSha, 'src/moved.ts', 'moved\n');
        await recordTip(cwd, ref, seen.b, 'conflict-ff');
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: REVIEW_DATA },
        })) as Post;
      },
      { customRole: SECURITY_REVIEWER, outcomes: REVIEW_OUTCOMES },
    );
    expect(seen.post?.json.accepted).toBe(false);
    const error = String(seen.post?.json.error);
    expect(error).toContain('the card branch moved during the review');
    expect(error).toContain(out.startSha.slice(0, 10));
    expect(error).toContain((seen.b as string).slice(0, 10));
    expect(out.outcomes()).toEqual([]);
  }, 120_000);

  it('C3b: the card branch moved during a custom test: refused as moved, nothing sent', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'test',
      async ({ cwd, ref, ctl, startSha }) => {
        await recordTip(cwd, ref, looseCommit(cwd, startSha, 'src/moved.ts', 'x\n'), 'rebased');
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'fail', note: 'red', data: { summary: 'red' } },
        })) as Post;
      },
      { customRole: QA_RUNNER, outcomes: TEST_OUTCOMES },
    );
    expect(seen.post?.json.accepted).toBe(false);
    expect(String(seen.post?.json.error)).toContain('the card branch moved during the test');
    expect(out.outcomes()).toEqual([]);
  }, 120_000);

  it('C3c: no record of the card branch in a custom review: refused, no head guessed, nothing sent', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'review',
      async ({ cwd, ref, ctl }) => {
        await dropTip(cwd, ref);
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: REVIEW_DATA },
        })) as Post;
      },
      { customRole: SECURITY_REVIEWER, outcomes: REVIEW_OUTCOMES },
    );
    expect(seen.post?.json.accepted).toBe(false);
    expect(String(seen.post?.json.error)).toContain('the card branch tip could not be confirmed');
    expect(out.outcomes()).toEqual([]);
  }, 120_000);

  it('D1: the built-in reviewer with the verdict named in the brief behaves as before', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'review',
      async ({ ctl }) => {
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: REVIEW_DATA },
        })) as Post;
      },
      { outcomes: REVIEW_OUTCOMES },
    );
    expect(seen.post?.json.accepted).toBe(true);
    expect(out.outcomes()[0]?.headSha).toBe(out.startSha);
  }, 120_000);

  it('E1: an outcome the server says is no verdict (a custom workflow review stage) carries no headSha', async () => {
    const seen: { post?: Post } = {};
    const out = await afterBuild(
      'review',
      async ({ ctl }) => {
        seen.post = (await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: REVIEW_DATA },
        })) as Post;
      },
      {
        customRole: SECURITY_REVIEWER,
        outcomes: REVIEW_OUTCOMES.map((x) => ({ ...x, verdict: null })),
      },
    );
    expect(seen.post?.json.accepted).toBe(true);
    const sent = out.outcomes();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('headSha');
  }, 120_000);
});
