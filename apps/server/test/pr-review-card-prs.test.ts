import { randomUUID } from 'node:crypto';
import { PR_NOTICE_CAPABILITY, PR_REVIEW_INTENT_CAPABILITY, streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyPrListResult, listReviewEligiblePrs } from '../src/commands/pr-only.ts';
import { prReviewQueue } from '../src/commands/pr-review-cap.ts';
import {
  applyPrReviewPostResult,
  applyPrReviewRunResult,
  dispatchPrReviews,
} from '../src/commands/pr-review-runs.ts';
import { pickWorkItemCard } from '../src/review/work-item.ts';
import { closeAdminPool } from './helpers/db.ts';
import { BASE, HEAD, manualWorld } from './helpers/pr-review-manual.ts';
import { until } from './helpers/world.ts';

/**
 * Pull requests that cards open, on a repository with PR-only review on: recorded, reviewed within the daily cap as an
 * advisory comment, linked to their own card, and never touching the board. Needs the test database (127.0.0.1:5433).
 */

const CARD_BRANCH = 'guildwise/card-branch-work';
const CRITERIA = ['The total shows in GBP', 'Old invoices keep their currency'];

let m: Awaited<ReturnType<typeof manualWorld>>;
let card: { id: string; ref: string; title: string };

beforeAll(async () => {
  m = await manualWorld();
  await m
    .db()
    .query(
      `UPDATE workstation_capabilities SET capabilities = capabilities || $2::text[] WHERE workstation_id=$1`,
      [m.w.workstationId, [PR_REVIEW_INTENT_CAPABILITY, PR_NOTICE_CAPABILITY]],
    );
  card = await m.w.card();
  await m
    .db()
    .query(
      `UPDATE cards SET branch_name=$2, fields = jsonb_set(fields, '{acceptanceCriteria}', $3::jsonb) WHERE id=$1`,
      [card.id, CARD_BRANCH, JSON.stringify(CRITERIA)],
    );
});
afterAll(async () => {
  m.r.close();
  await m.w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await m.clean();
  const q = m.db();
  await q.query('DELETE FROM pr_split_notices');
  await q.query('DELETE FROM pr_open_changes');
  await q.query(`UPDATE projects SET pr_review_daily_cap=20, size_budget=NULL, size_unit=NULL WHERE id=$1`, [
    m.w.projectId,
  ]);
});

const q = () => m.db();

/** The git host's answer to `repo.list_prs`, fed through the same path the runner's answer takes. */
async function poll(list: Array<{ n: number; head: string; lines?: number; minute?: number }>) {
  const requestId = randomUUID();
  await q().query(
    `INSERT INTO pr_review_polls (project_repo_id, request_id, workstation_id, state, requested_at)
     VALUES ($1,$2,$3,'pending',now())
     ON CONFLICT (project_repo_id) DO UPDATE SET request_id=EXCLUDED.request_id, state='pending'`,
    [m.w.repoId, requestId, m.w.workstationId],
  );
  await applyPrListResult(
    m.ctx(),
    { requestId, repoId: m.w.repoId },
    true,
    {
      ok: true,
      complete: true,
      changes: list.map((c) => ({
        id: String(c.n),
        url: `https://github.com/acme/toy/pull/${c.n}`,
        title: `Change ${c.n}`,
        author: 'dev',
        head: c.head,
        base: 'main',
        createdAt: new Date(Date.UTC(2030, 1, 1, 0, c.minute ?? 0)).toISOString(),
        changedLines: c.lines ?? 40,
        changedFiles: 2,
        crossRepo: false,
      })),
    },
    undefined,
  );
}
const prByChange = async (n: number) =>
  (await q().query('SELECT id, review_state, head_branch FROM pr_reviews WHERE change_id=$1', [String(n)]))
    .rows[0] as { id: string; review_state: string; head_branch: string } | undefined;
const runCommands = async () =>
  (await q().query(`SELECT id, payload FROM runner_commands WHERE type='pr_review.run' ORDER BY created_at`))
    .rows as Array<{ id: string; payload: any }>;
const board = async () => {
  const c = (await q().query('SELECT stage, status FROM cards WHERE id=$1', [card.id])).rows[0];
  const events = (
    await q().query('SELECT count(*)::int AS n FROM events WHERE stream_id=$1', [streamId.card(card.id)])
  ).rows[0].n;
  const cards = (await q().query('SELECT count(*)::int AS n FROM cards')).rows[0].n;
  const shifts = (await q().query('SELECT count(*)::int AS n FROM shifts')).rows[0].n;
  return { ...c, events, cards, shifts };
};

describe('a card PR on a PR-only repository', () => {
  it('is recorded, eligible and dispatched once within the daily cap', async () => {
    await q().query('UPDATE projects SET pr_review_daily_cap=1 WHERE id=$1', [m.w.projectId]);
    await poll([
      { n: 21, head: CARD_BRANCH, minute: 1 },
      { n: 22, head: 'feature/22', minute: 2 },
    ]);
    const pr = await prByChange(21);
    expect(pr).toMatchObject({ review_state: 'not_reviewed', head_branch: CARD_BRANCH });
    expect((await listReviewEligiblePrs(q(), m.w.projectId)).map((p) => p.changeId)).toEqual(['21', '22']);

    const queue = await prReviewQueue(q(), m.ctx(), m.w.projectId);
    expect(queue.items.map((i) => [i.changeId, i.slot])).toEqual([
      ['21', 'today'],
      ['22', 'later'],
    ]);

    expect(await dispatchPrReviews(m.ctx())).toBe(1);
    const runs = await runCommands();
    expect(runs.map((c) => c.payload.prNumber)).toEqual([21]);
    // the cap is used: a second pass starts nothing
    expect(await dispatchPrReviews(m.ctx())).toBe(0);
    expect(await runCommands()).toHaveLength(1);
  });

  it("is linked to its own card by branch: the reviewer gets that card's criteria", async () => {
    await poll([{ n: 23, head: CARD_BRANCH }]);
    expect(await dispatchPrReviews(m.ctx())).toBe(1);
    const [cmd] = await runCommands();
    // the title names no card and the card has no pull request url: the branch alone links it
    expect(cmd?.payload.workItem).toMatchObject({ source: 'card', title: card.title, criteria: CRITERIA });
  });

  it('the board is untouched by the run and its post, and the review is a comment', async () => {
    await poll([{ n: 24, head: CARD_BRANCH }]);
    const before = await board();
    expect(await dispatchPrReviews(m.ctx())).toBe(1);
    const [cmd] = await runCommands();
    await applyPrReviewRunResult(
      m.ctx(),
      cmd?.payload,
      true,
      {
        outcome: 'completed',
        headSha: HEAD,
        baseSha: BASE,
        durationMs: 60_000,
        summary: 'One thing to look at.',
        findings: [
          {
            path: 'src/a.ts',
            line: 3,
            severity: 'medium',
            title: 'Unused helper',
            body: 'Nothing calls it.',
            anchored: true,
            kind: 'bloat',
          },
        ],
      },
      undefined,
    );
    const post = await until(
      async () =>
        (await q().query(`SELECT payload FROM runner_commands WHERE type='pr_review.post'`)).rows[0]?.payload,
      3000,
      'post queued',
    );
    // the post payload carries no review event: the poster sends COMMENT, never APPROVE or REQUEST_CHANGES
    expect(JSON.stringify(post)).not.toMatch(/APPROVE|REQUEST_CHANGES/);
    expect(post).not.toHaveProperty('event');
    await applyPrReviewPostResult(
      m.ctx(),
      post,
      true,
      { ok: true, reviewUrl: 'https://github.com/acme/toy/pull/24#review-1', alreadyPosted: false },
      undefined,
    );
    expect((await prByChange(24))?.review_state).toBe('reviewed');
    expect(await board()).toEqual(before);
  });

  it('is never sent back for size, even over the budget', async () => {
    await q().query(`UPDATE projects SET size_budget=100, size_unit='changed_lines' WHERE id=$1`, [
      m.w.projectId,
    ]);
    await poll([{ n: 25, head: CARD_BRANCH, lines: 900 }]);
    expect((await prByChange(25))?.review_state).toBe('not_reviewed');
    const split = await q().query(
      `SELECT count(*)::int AS n FROM events WHERE type='PrReviewNeedsSplit' AND payload->>'prReviewId'=$1`,
      [(await prByChange(25))?.id],
    );
    expect(split.rows[0].n).toBe(0);
    expect((await q().query('SELECT count(*)::int AS n FROM pr_split_notices')).rows[0].n).toBe(0);
  });

  it('the owner can start its review by hand, and it is not counted against the cap', async () => {
    await poll([{ n: 26, head: CARD_BRANCH }]);
    const pr = await prByChange(26);
    const usedBefore = (await prReviewQueue(q(), m.ctx(), m.w.projectId)).used;
    const res = await m.trigger(pr?.id as string);
    expect(res.status).toBeLessThan(300);
    expect(await m.runs(pr?.id as string)).toMatchObject([{ state: 'running', trigger: 'manual' }]);
    expect((await prReviewQueue(q(), m.ctx(), m.w.projectId)).used).toBe(usedBefore);
  });
});

describe('the card link rule', () => {
  const row = (over: Partial<Parameters<typeof pickWorkItemCard>[0][number]>) => ({
    id: 'x',
    ref: 'GWP-1',
    title: 't',
    fields: {},
    prUrl: null,
    ...over,
  });
  const pr = {
    url: 'https://github.com/acme/toy/pull/7',
    title: 'GWP-2 work',
    headBranch: 'guildwise/gwp-3-x',
  };

  it('an exact branch match comes first, the newest card wins', () => {
    const cards = [
      row({ id: 'newest', ref: 'GWP-3', branchName: 'guildwise/gwp-3-x' }),
      row({ id: 'older', ref: 'GWP-4', branchName: 'guildwise/gwp-3-x' }),
      row({ id: 'by-url', ref: 'GWP-5', prUrl: pr.url }),
      row({ id: 'by-ref', ref: 'GWP-2' }),
    ];
    expect(pickWorkItemCard(cards, pr)).toEqual({ card: cards[0], ambiguous: false });
  });

  it('without a branch match the url and ref rules apply as before', () => {
    const cards = [
      row({ id: 'other', branchName: 'guildwise/other' }),
      row({ id: 'by-url', ref: 'GWP-5', prUrl: pr.url }),
    ];
    expect(pickWorkItemCard(cards, pr).card?.id).toBe('by-url');
    expect(pickWorkItemCard([row({ id: 'by-ref', ref: 'GWP-2' })], pr).card?.id).toBe('by-ref');
  });
});
