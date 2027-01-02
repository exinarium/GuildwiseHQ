import {
  PR_REVIEW_FOLLOWUP_CAPABILITY,
  PR_REVIEW_REPO_SETTINGS_DEFAULT,
  PR_REVIEW_SETTINGS_CAPABILITY,
  type PrReviewFinding,
  PrReviewPostPayloadSchema,
  REVIEWER_MODEL,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAdminPool } from './helpers/db.ts';
import { BASE, HEAD, manualWorld } from './helpers/pr-review-manual.ts';

/**
 * Per-repository PR review settings at run time: the round starts with the repository's model, sends the effort only
 * to a runner that takes it, and the run result posts no turned-off kind and never more than a kind's cap. Needs the
 * test database (127.0.0.1:5433).
 */

let m: Awaited<ReturnType<typeof manualWorld>>;

beforeAll(async () => {
  // a runner that announces the settings capability also posts advisory reviews (follow-up capability)
  m = await manualWorld({ capabilities: [PR_REVIEW_FOLLOWUP_CAPABILITY] });
});
afterAll(async () => {
  m.r.close();
  await m.w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await m.clean();
  await m.db().query('UPDATE project_repos SET pr_review_settings=NULL WHERE id=$1', [m.w.repoId]);
  await setCapability(false);
});

const settingsUrl = () => `/api/projects/${m.w.projectId}/repos/${m.w.repoId}/pr-review-settings`;
async function save(settings: unknown) {
  const res = await m.owner('PUT', settingsUrl(), { settings });
  expect(res.status).toBe(200);
}
async function setCapability(on: boolean) {
  await m
    .db()
    .query(
      `UPDATE workstation_capabilities SET capabilities = array_remove(capabilities, $2::text) WHERE workstation_id=$1`,
      [m.w.workstationId, PR_REVIEW_SETTINGS_CAPABILITY],
    );
  if (on)
    await m
      .db()
      .query(
        `UPDATE workstation_capabilities SET capabilities = capabilities || $2::text[] WHERE workstation_id=$1`,
        [m.w.workstationId, [PR_REVIEW_SETTINGS_CAPABILITY]],
      );
}
/** Starts a review by hand and returns the reviewer command's payload and the run row. */
async function startByHand() {
  const prId = await m.addPr();
  const res = await m.trigger(prId);
  expect(res.status).toBeLessThan(300);
  const cmd = (
    await m
      .db()
      .query(
        `SELECT c.payload FROM runner_commands c WHERE c.type='pr_review.run' AND c.payload->>'prReviewId'=$1`,
        [prId],
      )
  ).rows[0] as { payload: any };
  const run = (
    await m
      .db()
      .query('SELECT id, model, effort, house_rules FROM pr_review_runs WHERE pr_review_id=$1', [prId])
  ).rows[0] as { id: string; model: string; effort: string | null; house_rules: unknown };
  return { prId, payload: cmd.payload, run };
}

const finding = (i: number, kind: PrReviewFinding['kind']): PrReviewFinding => ({
  path: `src/f${i}.ts`,
  line: 3,
  severity: 'medium',
  title: `${kind}-finding-${i}`,
  body: 'b',
  anchored: true,
  kind,
});

describe('round start with repository settings', () => {
  it('a repository without settings runs today: the default model, no effort', async () => {
    await setCapability(true);
    const { payload, run } = await startByHand();
    expect(payload.model).toBe(REVIEWER_MODEL.first.model);
    expect(payload).not.toHaveProperty('effort');
    expect(run.effort).toBeNull();
  });

  it('uses the configured model; the effort goes only to a runner that takes it', async () => {
    await save({ ...PR_REVIEW_REPO_SETTINGS_DEFAULT, model: 'opus', effort: 'high' });
    const old = await startByHand();
    expect(old.payload.model).toBe('opus');
    expect(old.payload).not.toHaveProperty('effort');
    expect(old.run).toMatchObject({ model: 'opus', effort: null });

    await m.clean();
    await setCapability(true);
    const current = await startByHand();
    expect(current.payload).toMatchObject({ model: 'opus', effort: 'high' });
    expect(current.run).toMatchObject({ model: 'opus', effort: 'high' });
  });
});

describe('the run result with repository settings', () => {
  it('posts no turned-off kind, keeps each kind within its cap and names REVIEW.md', async () => {
    await setCapability(true);
    await save({
      ...PR_REVIEW_REPO_SETTINGS_DEFAULT,
      postedKinds: ['defect', 'criteria', 'scope', 'test'],
      capPerKind: { test: 1 },
    });
    const prId = await m.addPr();
    let from = m.r.received.length;
    expect((await m.trigger(prId)).status).toBeLessThan(300);
    const runCmd: any = await m.r.waitFor('command', (f: any) => f.command === 'pr_review.run', 5000, from);
    await m.r.barrier();
    from = m.r.received.length;
    m.r.send('command.result', {
      commandId: runCmd.commandId,
      ok: true,
      result: {
        outcome: 'completed',
        headSha: HEAD,
        baseSha: BASE,
        durationMs: 60_000,
        changedLines: 500,
        summary: 'Adds a helper.',
        findings: [
          finding(1, 'defect'),
          finding(2, 'bloat'),
          finding(3, 'bloat'),
          finding(4, 'test'),
          finding(5, 'test'),
        ],
        houseRules: { source: 'head', bytes: 120, truncated: false, changed: false },
      },
    });
    await m.r.barrier();
    await m.ctx().notifier.flush();
    const postCmd: any = await m.r.waitFor('command', (f: any) => f.command === 'pr_review.post', 5000, from);
    const post = PrReviewPostPayloadSchema.parse(postCmd.payload);
    const run = (await m.db().query('SELECT id FROM pr_review_runs WHERE pr_review_id=$1', [prId])).rows[0];
    const text = JSON.stringify(post);
    expect(text).not.toContain('bloat-finding');
    expect(text).toContain('defect-finding-1');
    const titles = post.findings.map((f) => f.finding.title);
    expect(titles.filter((t) => t.includes('test-finding'))).toHaveLength(1);
    expect(titles.filter((t) => t.includes('defect-finding'))).toHaveLength(1);
    expect(text).toContain('house rules from REVIEW.md');
    const stored = (await m.db().query('SELECT house_rules FROM pr_review_runs WHERE id=$1', [run.id]))
      .rows[0];
    expect(stored.house_rules).toEqual({ source: 'head', bytes: 120, truncated: false, changed: false });
  });
});
