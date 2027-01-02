import { randomUUID } from 'node:crypto';
import { PR_REVIEW_FOLLOWUP_CAPABILITY, PrReviewPostPayloadSchema } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyPrReviewRunResult } from '../src/commands/pr-review-runs.ts';
import { closeAdminPool } from './helpers/db.ts';
import { BASE, HEAD, manualWorld } from './helpers/pr-review-manual.ts';
import { ok } from './helpers/world.ts';

/**
 * A follow-up round end to end on the server: the earlier open findings go to the runner, a fixed one is marked fixed on
 * its comment, a repeat of an open one is never posted again, and the read model shows it. Needs the test database
 * (127.0.0.1:5433).
 */

const HEAD2 = 'd'.repeat(40);
let m: Awaited<ReturnType<typeof manualWorld>>;

beforeAll(async () => {
  m = await manualWorld({ capabilities: [PR_REVIEW_FOLLOWUP_CAPABILITY] });
});
afterAll(async () => {
  m.r.close();
  await m.w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await m.clean();
});

const finding = (over: Record<string, unknown> = {}) => ({
  path: 'src/a.ts',
  line: 12,
  severity: 'high' as const,
  title: 'Null deref',
  body: 'x may be null here',
  anchored: true,
  ...over,
});

async function command(type: string, from: number): Promise<any> {
  const cmd: any = await m.r.waitFor('command', (f: any) => f.command === type, 5000, from);
  await m.r.barrier();
  return cmd;
}
async function answer(cmd: any, result: unknown) {
  m.r.send('command.result', { commandId: cmd.commandId, ok: true, result });
  await m.r.barrier();
  await m.ctx().notifier.flush();
}
const findingRows = async (prId: string) =>
  (
    await m.db().query(
      `SELECT id, title, disposition, merged_into, posted, status, fixed_note, comment_id, run_id FROM pr_review_findings
          WHERE pr_review_id=$1 ORDER BY title`,
      [prId],
    )
  ).rows;

describe('a follow-up round after new commits', () => {
  it('sends the open findings, closes the fixed one on its comment, never reposts a repeat, and the read model shows it', async () => {
    const pr = await m.addPr();

    // ---- round 1: two findings posted, each with its inline comment
    let from = m.r.received.length;
    expect((await m.trigger(pr)).status).toBe(200);
    const run1 = await command('pr_review.run', from);
    expect(run1.payload.previous).toBeUndefined();
    from = m.r.received.length;
    await answer(run1, {
      outcome: 'completed',
      headSha: HEAD,
      baseSha: BASE,
      durationMs: 1000,
      summary: 'Adds a parser.',
      findings: [
        finding({ title: 'Null deref', kind: 'defect' }),
        finding({
          path: 'src/b.ts',
          line: 40,
          title: 'Missing test for empty input',
          kind: 'test',
          severity: 'low',
        }),
      ],
    });
    const post1 = await command('pr_review.post', from);
    const byTitle1 = Object.fromEntries((await findingRows(pr)).map((f) => [f.title, f]));
    const deref = byTitle1['Null deref'];
    const missing = byTitle1['Missing test for empty input'];
    await answer(post1, {
      ok: true,
      reviewUrl: 'https://github.com/acme/toy/pull/100#review-1',
      alreadyPosted: false,
      comments: [
        { findingId: deref.id, commentId: 601 },
        { findingId: missing.id, commentId: 602 },
      ],
    });
    const first = await m.prOf(pr);
    expect(first).toMatchObject({ state: 'reviewed', manualAction: { kind: 'review_again' } });

    // ---- round 2: review_again sends the earlier open findings as E1, E2 with their comments
    from = m.r.received.length;
    expect((await m.trigger(pr)).status).toBe(200);
    const run2 = await command('pr_review.run', from);
    expect(run2.payload.previous).toMatchObject({ headSha: HEAD });
    expect(run2.payload.previous.findings.map((f: any) => [f.ref, f.findingId, f.commentId]).sort()).toEqual(
      [
        ['E1', deref.id, 601],
        ['E2', missing.id, 602],
      ].sort(),
    );
    // while the follow-up runs the page says so and keeps the earlier review link
    expect((await m.prOf(pr)).lastRun).toMatchObject({
      state: 'running',
      followUp: { sinceSha: HEAD },
      lastPostedReviewUrl: 'https://github.com/acme/toy/pull/100#review-1',
      allPostedCount: 2,
    });

    from = m.r.received.length;
    await answer(run2, {
      outcome: 'completed',
      headSha: HEAD2,
      baseSha: BASE,
      durationMs: 1000,
      summary: 'Guards the parser.',
      followUp: { sinceSha: HEAD, rewritten: false },
      resolved: [{ findingId: deref.id, note: 'The value is now checked before use.' }],
      findings: [
        // repeats the still-open "Missing test" finding: merged into it, never posted again
        finding({
          path: 'src/b.ts',
          line: 41,
          title: 'Missing test for the empty input',
          kind: 'test',
          severity: 'low',
        }),
        finding({ path: 'src/c.ts', line: 3, title: 'Off by one in the loop', kind: 'defect' }),
      ],
    });
    const post2 = await command('pr_review.post', from);
    const body = PrReviewPostPayloadSchema.parse(post2.payload);
    const rows2 = await findingRows(pr);
    const repeat = rows2.find((f) => f.title === 'Missing test for the empty input');
    const fresh = rows2.find((f) => f.title === 'Off by one in the loop');
    expect(repeat).toMatchObject({ disposition: 'merged', merged_into: missing.id });
    expect(body.findings.map((f) => f.findingId)).toEqual([fresh.id]);
    expect(body.fixed).toEqual([
      { findingId: deref.id, commentId: 601, sha: HEAD2, note: 'The value is now checked before use.' },
    ]);
    expect(body.headMarker).toContain(HEAD2);
    expect(body.summary).toMatch(/1 earlier finding closed/);

    await answer(post2, {
      ok: true,
      reviewUrl: 'https://github.com/acme/toy/pull/100#review-2',
      alreadyPosted: false,
      comments: [{ findingId: fresh.id, commentId: 603 }],
      fixedMarked: [deref.id],
    });

    // ---- stored
    const after = Object.fromEntries((await findingRows(pr)).map((f) => [f.title, f]));
    expect(after['Null deref']).toMatchObject({
      status: 'fixed',
      fixed_note: 'The value is now checked before use.',
    });
    expect(after['Missing test for empty input']).toMatchObject({ status: 'open', comment_id: '602' });
    expect(after['Off by one in the loop']).toMatchObject({
      status: 'open',
      posted: true,
      comment_id: '603',
    });
    expect(after['Missing test for the empty input'].posted).toBe(false);
    const round2 = (
      await m.db().query(
        `SELECT state, closed_count, since_sha, head_sha, follow_up_of_round_id FROM pr_review_rounds
            WHERE pr_review_id=$1 ORDER BY started_at DESC LIMIT 1`,
        [pr],
      )
    ).rows[0];
    expect(round2).toMatchObject({ state: 'posted', closed_count: 1, since_sha: HEAD, head_sha: HEAD2 });
    expect(round2.follow_up_of_round_id).not.toBeNull();

    // ---- read model
    expect((await m.prOf(pr)).lastRun).toMatchObject({
      state: 'posted',
      closedCount: 1,
      followUp: { sinceSha: HEAD },
      reviewUrl: 'https://github.com/acme/toy/pull/100#review-2',
      lastPostedReviewUrl: 'https://github.com/acme/toy/pull/100#review-2',
    });
    const listed = (await ok<any>(m.owner('GET', `/api/pr-reviews/${pr}/findings`))).findings as any[];
    // open first, by kind (defect before test), then fixed
    expect(listed.map((f) => [f.title, f.status])).toEqual([
      ['Off by one in the loop', 'open'],
      ['Missing test for empty input', 'open'],
      ['Null deref', 'fixed'],
    ]);
    expect(listed.find((f) => f.title === 'Null deref')).toMatchObject({
      fixedNote: 'The value is now checked before use.',
      kind: 'defect',
    });
  });

  it('an unchanged head ends the follow-up as unchanged: nothing is posted and the page says so', async () => {
    const pr = await m.addPr();
    let from = m.r.received.length;
    expect((await m.trigger(pr)).status).toBe(200);
    const run1 = await command('pr_review.run', from);
    from = m.r.received.length;
    await answer(run1, {
      outcome: 'completed',
      headSha: HEAD,
      baseSha: BASE,
      durationMs: 1000,
      summary: 'Adds a parser.',
      findings: [finding()],
    });
    const post1 = await command('pr_review.post', from);
    await answer(post1, {
      ok: true,
      reviewUrl: 'https://github.com/acme/toy/pull/100#review-1',
      alreadyPosted: false,
    });

    from = m.r.received.length;
    expect((await m.trigger(pr)).status).toBe(200);
    const run2 = await command('pr_review.run', from);
    const postsBefore = (
      await m.db().query(`SELECT count(*)::int AS n FROM runner_commands WHERE type='pr_review.post'`)
    ).rows[0].n;
    await answer(run2, { outcome: 'unchanged', headSha: HEAD, durationMs: 50 });
    expect(
      (await m.db().query(`SELECT count(*)::int AS n FROM runner_commands WHERE type='pr_review.post'`))
        .rows[0].n,
    ).toBe(postsBefore);
    // a partner run of the same round that answers later is recorded unchanged too (it does not stay running)
    const partner = randomUUID();
    await m.db().query(
      `INSERT INTO pr_review_runs (id, pr_review_id, project_id, reviewer, runtime, model, workstation_id, state,
                                     timeout_ms, started_at, trigger, round_id)
         VALUES ($1,$2,$3,'second','claude-code','opus',$4,'running',600000,now(),'manual',$5)`,
      [partner, pr, m.w.projectId, m.w.workstationId, run2.payload.runId],
    );
    await applyPrReviewRunResult(
      m.ctx(),
      { ...run2.payload, runId: partner, reviewer: 'second' },
      true,
      {
        outcome: 'completed',
        headSha: HEAD,
        baseSha: BASE,
        durationMs: 70,
        summary: 'x',
        findings: [finding()],
      },
      undefined,
    );
    const states = (
      await m.db().query('SELECT id, state FROM pr_review_runs WHERE round_id=$1', [run2.payload.runId])
    ).rows;
    expect(states.map((x) => x.state)).toEqual(['unchanged', 'unchanged']);
    expect(
      (await m.db().query(`SELECT count(*)::int AS n FROM runner_commands WHERE type='pr_review.post'`))
        .rows[0].n,
    ).toBe(postsBefore);
    expect(await m.prOf(pr)).toMatchObject({
      state: 'reviewed',
      lastRun: {
        state: 'unchanged',
        lastPostedReviewUrl: 'https://github.com/acme/toy/pull/100#review-1',
        allPostedCount: 1,
      },
      manualAction: { kind: 'review_again' },
    });
  });
});
