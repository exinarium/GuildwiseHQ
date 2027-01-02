import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HygieneRepoSpec } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { hygieneRepo } from '../src/devops/hygiene.ts';
import { type BranchMove, branchMoveLine, casUpdateRef, setBranchMoveLog } from '../src/git/git.ts';
import { recordTip } from '../src/git/pushable-tips.ts';
import type { Logger } from '../src/log.ts';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness, worktreeOf } from './harness.ts';
import { cleanupTmp, makeRepo, sh, tmp, waitUntil } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * gate-fixes-4 T5 (F2: the agent's base is origin's sha) and T7 (R6: labelled moves and INFO lines), through the runner's
 * supervisor with a scripted runtime.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  setBranchMoveLog(null);
});

const outcome = (outcomeId: string, note = 'n') => ({
  report: { kind: 'outcome', outcomeId, note, data: {} },
});

function capture(): { log: Logger; info: string[]; warn: string[] } {
  const info: string[] = [];
  const warn: string[] = [];
  return {
    info,
    warn,
    log: { info: (m: string) => void info.push(m), warn: (m: string) => void warn.push(m), error() {} },
  };
}

async function start(log: Logger, script: ConstructorParameters<typeof ScriptedAdapter>[0] = async () => {}) {
  const adapter = new ScriptedAdapter(script);
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]), log });
  return adapter;
}

const originMain = (h: Harness) => sh(h.repo.origin, 'git', ['rev-parse', 'main']);
const noteOf = (md: string) => /## Base commit\n[^\n]*`([0-9a-f]{40})`/.exec(md)?.[1];

describe('T5: the agent gets origin base as a sha', () => {
  it('a card shift: "Base commit" names origin\'s tip, INFO lines name the start head and the Rule D record', async () => {
    const c = capture();
    const adapter = await start(c.log, async (_i, ctl) => {
      await ctl.post('/v1/report', outcome('handoff', 'built'));
    });
    const { ended } = await h!.runShift({ stage: 'build' });
    expect(ended.outcome).toBe('reported');
    // the base commit is a per-shift note: it opens the first message, never the instruction block
    const md = adapter.inputs[0]?.prompt as string;
    const o = originMain(h!);
    expect(noteOf(md)).toBe(o);
    expect(md).toContain(`git diff ${o}...HEAD`);
    expect(adapter.instructions[0]).not.toContain(o);
    expect(
      c.info.some((l) =>
        new RegExp(`TOY-1 shift .*: head ${o.slice(0, 7)} at start, base ${o.slice(0, 7)}$`).test(l),
      ),
    ).toBe(true);
    expect(c.info.some((l) => /: Rule D record aom\/\S+ = [0-9a-f]{7} \(shift-end\)$/.test(l))).toBe(true);
  });

  it('a forged refs/remotes/origin/main (with a "fetch:" reflog line) never becomes the base commit', async () => {
    const c = capture();
    const adapter = await start(c.log);
    const real = originMain(h!);
    const forged = sh(h!.repo.clone, 'git', [
      'commit-tree',
      `${real}^{tree}`,
      '-p',
      real,
      '-m',
      'forged base',
    ]);
    sh(h!.repo.clone, 'git', ['update-ref', '-m', 'fetch: fast-forward', 'refs/remotes/origin/main', forged]);
    await h!.runShift({ stage: 'build' });
    const md = adapter.inputs[0]?.prompt as string;
    expect(noteOf(md)).toBe(real);
    expect(md).not.toContain(forged);
  });

  it('a resumed shift keeps the base commit it started with', async () => {
    const c = capture();
    const adapter = await start(c.log, async (_i, ctl) => {
      await ctl.post('/v1/report', outcome('handoff', 'resumed'));
    });
    const first = originMain(h!);
    // origin moves after the shift started (before the restart)
    const other = join(tmp(), 'other');
    sh(h!.repo.root, 'git', ['clone', '-q', h!.repo.origin, other]);
    writeFileSync(join(other, 'later.txt'), 'later\n');
    sh(other, 'git', ['add', '-A']);
    sh(other, 'git', ['commit', '-qm', 'later']);
    sh(other, 'git', ['push', '-q', 'origin', 'main']);
    expect(originMain(h!)).not.toBe(first);
    const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized });
    const dir = join(h!.dataDir, 'active-shifts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${msg.shiftId}.json`),
      JSON.stringify({ msg, startedSent: true, baseSha: first }),
    );
    h!.runner.supervisor.resumePersisted();
    await h!.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 30_000);
    expect(noteOf(adapter.inputs.at(-1)?.prompt as string)).toBe(first);
  });
});

describe('T5: the guard no longer treats the local base branch as base content', () => {
  it("an architect's fast-forward onto a hand commit of local main is not exempt: the code it brings is refused", async () => {
    const REPORT = 'docs/investigations/TOY-1-add-greeting.md';
    const seen: Record<string, { status: number; json: any }> = {};
    const c = capture();
    await start(c.log, async (i, ctl) => {
      sh(i.cwd, 'git', ['merge', '-q', '--ff-only', 'main']); // onto the hand commit
      mkdirSync(join(i.cwd, 'docs', 'investigations'), { recursive: true });
      writeFileSync(join(i.cwd, REPORT), '# TOY-1\n');
      sh(i.cwd, 'git', ['add', '-A']);
      sh(i.cwd, 'git', ['commit', '-qm', 'report']);
      seen.first = (await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'handoff',
          note: 'done',
          data: { reportPath: REPORT, summary: 'x', location: 'repo' },
        },
      })) as { status: number; json: any };
    });
    // a hand commit of product code on the clone's local main, never pushed
    mkdirSync(join(h!.repo.clone, 'src'), { recursive: true });
    writeFileSync(join(h!.repo.clone, 'src', 'hand.ts'), 'export const hand = 1;\n');
    sh(h!.repo.clone, 'git', ['add', '-A']);
    sh(h!.repo.clone, 'git', ['commit', '-qm', 'hand commit']);
    await h!.runShift({
      stage: 'investigate',
      briefExtra: {
        investigation: {
          reportPath: REPORT,
          location: 'repo',
          folder: 'docs/investigations',
          investigationOnly: false,
          mergeMainFirst: false,
        },
      },
    });
    expect(seen.first?.status).toBe(422);
    expect(seen.first?.json.guardViolations.map((v: { rule: string }) => v.rule)).toContain(
      'architect_edited_non_docs',
    );
  });
});

describe('T7: runner moves of a card branch are labelled and logged', () => {
  it('the pre-shift rebase that leaves out a hand commit: a WARN, a labelled reflog entry and an INFO move line', async () => {
    const c = capture();
    await start(c.log);
    await h!.runShift({ stage: 'build' });
    const wt = worktreeOf(h!);
    const branch = sh(wt, 'git', ['branch', '--show-current']);
    // a hand commit on the clone's local main, carried into the card by a rebase onto main, plus a card commit; the
    // builder's shift end recorded it
    writeFileSync(join(h!.repo.clone, 'HAND.md'), 'hand\n');
    sh(h!.repo.clone, 'git', ['add', '-A']);
    sh(h!.repo.clone, 'git', ['commit', '-qm', 'hand commit']);
    sh(wt, 'git', ['rebase', '-q', 'main']);
    writeFileSync(join(wt, 'card.txt'), 'card\n');
    sh(wt, 'git', ['add', '-A']);
    sh(wt, 'git', ['commit', '-qm', 'card']);
    const before = sh(wt, 'git', ['rev-parse', 'HEAD']);
    await recordTip(wt, `refs/heads/${branch}`, before, 'shift-end');
    await h!.runShift({ stage: 'review', rebase: true });
    const after = sh(wt, 'git', ['rev-parse', 'HEAD']);
    expect(after).not.toBe(before);
    expect(sh(wt, 'git', ['ls-tree', '--name-only', 'HEAD'])).not.toContain('HAND.md');
    expect(
      c.warn.some((l) =>
        /left out 1 commit because it is on this clone's local main and not on origin: [0-9a-f]{10} hand commit/.test(
          l,
        ),
      ),
    ).toBe(true);
    expect(sh(wt, 'git', ['reflog', '-1', '--format=%gs', branch])).toMatch(
      /^guildwise runner: rebase onto origin\/main [0-9a-f]{7}, leaving out 1 local-only commit\(s\) \(before the review shift\) \([0-9a-f]{7} -> [0-9a-f]{7}\)$/,
    );
    await waitUntil(
      () => c.info.some((l) => l.startsWith(`runner moved ${branch} in `)),
      5000,
      'the move line',
    );
    const line = c.info.find((l) => l.startsWith(`runner moved ${branch} in `)) as string;
    expect(line).toContain(`${before.slice(0, 7)} -> ${after.slice(0, 7)}`);
    expect(line).not.toMatch(/https?:|origin\.git/);
  });

  it('casUpdateRef: a labelled reflog entry; the listener names the local path, never the remote URL', async () => {
    const repo = makeRepo();
    const secret = 'ghp_SECRETSECRETSECRETSECRETSECRET1234';
    sh(repo.clone, 'git', [
      'remote',
      'set-url',
      'origin',
      `https://x-access-token:${secret}@example.test/r.git`,
    ]);
    const base = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    const next = sh(repo.clone, 'git', ['commit-tree', `${base}^{tree}`, '-p', base, '-m', 'next']);
    sh(repo.clone, 'git', ['branch', 'side', base]);
    const seen: BranchMove[] = [];
    setBranchMoveLog((m) => void seen.push(m));
    expect(
      (await casUpdateRef(repo.clone, 'refs/heads/side', next, base, 'hygiene: fast-forward to origin'))
        .exitCode,
    ).toBe(0);
    expect(sh(repo.clone, 'git', ['reflog', '-1', '--format=%gs', 'side'])).toBe(
      `guildwise runner: hygiene: fast-forward to origin (${base.slice(0, 7)} -> ${next.slice(0, 7)})`,
    );
    expect(seen).toEqual([
      { repo: repo.clone, branch: 'side', from: base, to: next, why: 'hygiene: fast-forward to origin' },
    ]);
    expect(branchMoveLine(seen[0] as BranchMove)).not.toContain(secret);
    // a ref that moved meanwhile is not moved, and nothing is logged
    expect((await casUpdateRef(repo.clone, 'refs/heads/side', base, base, 'again')).exitCode).not.toBe(0);
    expect(seen).toHaveLength(1);
  });
});

describe('Rework 2 (gate O6): a hand commit on the local main while a real builder shift runs', () => {
  const hygieneSpec = (h: Harness): HygieneRepoSpec => ({
    repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    projectKey: 'TOY',
    projectName: 'Toy',
    name: 'toy',
    localPath: h.repo.clone,
    remoteUrl: h.repo.origin,
    workingBranch: 'main',
    branchSource: 'repo',
    branchPrefix: 'aom/',
    finishedBranches: [],
    mainBranch: null,
    finishedCards: [],
  });
  const handCommit = (h: Harness) => {
    writeFileSync(join(h.repo.clone, 'HAND.md'), 'hand\n');
    sh(h.repo.clone, 'git', ['add', '-A']);
    sh(h.repo.clone, 'git', ['commit', '-qm', 'hand commit during the shift']);
    return sh(h.repo.clone, 'git', ['rev-parse', 'HEAD']);
  };

  it('the handoff is accepted (a WARN), the card proceeds without the hand commit, main is NOT PUSHED', async () => {
    const c = capture();
    const seen: Record<string, { status: number; json: any }> = {};
    let h0 = '';
    await start(c.log, async (i, ctl) => {
      h0 = handCommit(h!); // a person, in the owner's checkout, while the builder works
      writeFileSync(join(i.cwd, 'card.txt'), 'card\n');
      sh(i.cwd, 'git', ['add', '-A']);
      sh(i.cwd, 'git', ['commit', '-qm', 'card work']);
      seen.handoff = (await ctl.post('/v1/report', outcome('handoff', 'built'))) as {
        status: number;
        json: any;
      };
    });
    await hygieneRepo(hygieneSpec(h!)); // the clone is known before the shift
    const before = originMain(h!);
    const { ended } = await h!.runShift({ stage: 'build' });
    expect(seen.handoff?.status).toBe(200);
    expect(ended.outcome).toBe('reported');
    expect(ended.guardViolations ?? []).toEqual([]);
    expect(c.warn.some((l) => /main gained commits during the shift/.test(l))).toBe(true);
    const wt = worktreeOf(h!);
    expect(sh(wt, 'git', ['ls-tree', '--name-only', 'HEAD'])).not.toContain('HAND.md');
    const hy = await hygieneRepo(hygieneSpec(h!));
    expect(hy.result.notPushedSha).toBe(h0);
    expect(originMain(h!)).toBe(before);
  });

  it('kept: a shift with no commit of its own while main gained one is refused (commits_on_other_branch)', async () => {
    const c = capture();
    const seen: Record<string, { status: number; json: any }> = {};
    await start(c.log, async (_i, ctl) => {
      handCommit(h!);
      seen.handoff = (await ctl.post('/v1/report', outcome('handoff', 'built'))) as {
        status: number;
        json: any;
      };
    });
    await h!.runShift({ stage: 'build' });
    expect(seen.handoff?.status).toBe(422);
    expect(seen.handoff?.json.guardViolations.map((v: { rule: string }) => v.rule)).toContain(
      'commits_on_other_branch',
    );
  });
});

describe('Rework 3: a hand commit on the local main during a review shift', () => {
  it('GWP-358: the review verdict is refused (readonly_ref_changed) and main is put back', async () => {
    const c = capture();
    const seen: Record<string, { status: number; json: any }> = {};
    let stage = 'build';
    await start(c.log, async (i, ctl) => {
      if (stage === 'build') {
        writeFileSync(join(i.cwd, 'card.txt'), 'card\n');
        sh(i.cwd, 'git', ['add', '-A']);
        sh(i.cwd, 'git', ['commit', '-qm', 'card work']);
        await ctl.post('/v1/report', outcome('handoff', 'built'));
        return;
      }
      writeFileSync(join(h!.repo.clone, 'HAND.md'), 'hand\n');
      sh(h!.repo.clone, 'git', ['add', '-A']);
      sh(h!.repo.clone, 'git', ['commit', '-qm', 'hand commit during the review']);
      seen.review = (await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'approve',
          note: 'ok',
          data: {
            score: 5,
            risk: 'low',
            riskAnalysis: 'small change',
            checklist: {
              items: [{ kind: 'acceptance', text: 'c', class: 'required', verdict: 'met', reason: 'ok' }],
            },
          },
        },
      })) as { status: number; json: any };
    });
    await h!.runShift({ stage: 'build' });
    stage = 'review';
    const mainBefore = sh(h!.repo.clone, 'git', ['rev-parse', 'refs/heads/main']);
    await h!.runShift({ stage: 'review' });
    // owner decision (GWP-358): a read-only shift may not move a ref, the owner's hand commit included; the runner puts it back
    expect(seen.review?.status).toBe(422);
    expect(JSON.stringify(seen.review?.json)).toMatch(/readonly_ref_changed/);
    expect(JSON.stringify(seen.review?.json)).not.toMatch(/commits_on_other_branch/);
    expect(sh(h!.repo.clone, 'git', ['rev-parse', 'refs/heads/main'])).toBe(mainBefore);
  });
});
