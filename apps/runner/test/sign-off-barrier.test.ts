import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CommitAs } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness, worktreeOf } from './harness.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

cleanupTmp();

const ID: CommitAs = { name: 'Pieter Jordaan', email: 'pieter@example.test' };

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const commit = (cwd: string, env: Record<string, string>, file: string): void => {
  writeFileSync(join(cwd, file), `${file}\n`);
  sh(cwd, 'git', ['add', '-A']);
  execFileSync('git', ['commit', '--no-verify', '-qm', `Add ${file}`], {
    cwd,
    env: { ...process.env, ...env },
  });
};

describe('no sign-off starts under a running read-only shift of the card', () => {
  it('a review that arrives while the build is still ending starts after its end-of-shift sign-off', async () => {
    const repo = makeRepo();
    const seen: { reviewStart?: string; review?: { status: number; json: any } } = {};
    let reviewId = '';
    const adapter = new ScriptedAdapter(async (i, ctl) => {
      if (!reviewId) {
        // the build: hands off, then the server already starts the review while this shift is still ending
        commit(i.cwd, i.env, 'a.ts');
        await ctl.post('/v1/report', {
          report: { kind: 'outcome', outcomeId: 'handoff', note: 'n', data: {} },
        });
        const msg = makeShiftStart({ stage: 'review', remoteNormalized: repo.remoteNormalized });
        reviewId = msg.shiftId as string;
        h!.server.send('shift.start', msg);
        await new Promise((r) => setTimeout(r, 1_500));
        // a commit after the handoff: the end-of-shift seal has work and moves the branch
        commit(i.cwd, i.env, 'b.ts');
        return;
      }
      seen.reviewStart = sh(i.cwd, 'git', ['rev-parse', 'HEAD']);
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
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
    await h.runShift({
      stage: 'build',
      startExtra: { commitAs: ID, postAs: { repos: [], signOff: [repo.remoteNormalized] } },
    });
    const wt = worktreeOf(h);
    const signedTip = sh(wt, 'git', ['rev-parse', 'HEAD']);
    expect(sh(wt, 'git', ['log', '-1', '--format=%B', 'HEAD'])).toContain('Signed-off-by:');
    await h.server.waitFor('shift.ended', (m) => m.shiftId === reviewId, 60_000);
    await h.runner.supervisor.whenSettled(reviewId);
    // the review started on the signed tip, and its verdict passed the guard
    expect(seen.reviewStart).toBe(signedTip);
    expect(seen.review?.status).toBe(200);
    expect(seen.review?.json.guardViolations ?? []).toEqual([]);
  });
});
