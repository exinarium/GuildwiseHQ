import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepSubworkflows } from '../src/commands/subworkflows.ts';
import { agentView, candidateCards } from '../src/dispatcher/candidates.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import {
  designed,
  EVIDENCE,
  handoffEv,
  hireLeanTeam,
  leanAttach,
  leanPipeline,
  planned,
  resetLean,
  rpcOf,
  SHA1,
  SHA2,
  verdict,
} from './helpers/lean.ts';
import { approvalStepBody } from './helpers/passkey-proof.ts';
import { cardRow, eventsOfType, testPass } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
let rpc: ReturnType<typeof rpcOf>;
beforeAll(async () => {
  // `code` version 6 is the lean team flow; the lean suites keep it active (the classic suites run on v5).
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner();
  p = leanPipeline(w, r);
  rpc = rpcOf(r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const call = async (method: string, url: string, body?: unknown, status = 200, cookie = w.owner.cookie) => {
  // an owner approval is made with a passkey (the card's open approval, at the commit it shows)
  const approving = method === 'POST' ? /\/api\/cards\/([^/]+)\/approval\/approve$/.exec(url) : null;
  const sent =
    approving && body !== undefined && typeof body === 'object'
      ? await approvalStepBody(w, approving[1] as string, cookie, body as Record<string, unknown>)
      : body;
  return ok<any>(w.t.req(method, url, { cookie, ...(sent !== undefined ? { body: sent } : {}) }), status);
};
const sweep = () => sweepSubworkflows(w.t.app.ctx);
const dispatcher = () => w.t.app.ctx.services.dispatcher;

async function team(opts: { reviewers?: string[]; builders?: string[] } = {}) {
  await freshState();
  await resetLean();
  dispatcher().cooldown.clear();
  await hireLeanTeam(w, opts);
}

/** A card through Planning and design, waiting in Build. */
async function cardInBuild(over: Record<string, unknown> = {}) {
  const card = await w.card(over);
  await p.run('Pia', planned());
  await p.run('Arc', designed(card.ref));
  expect((await cardRow(card.id)).stage).toBe('build');
  return card;
}

/** A card handed off by the builder (small, evidence for SHA1), waiting in Pre-review. */
async function cardInPreReview(over: Record<string, unknown> = {}, paths?: string[]) {
  const card = await cardInBuild(over);
  await p.runAt('Bea', handoffEv(), leanAttach(SHA1, paths), SHA1);
  expect((await cardRow(card.id)).stage).toBe('pre_review');
  return card;
}

describe('the lean team flow (code v6) end to end', () => {
  it('a new project on code (v6) runs a small card through every stage with the mock team', async () => {
    await team();
    const card = await w.card({ title: 'Lean card' });
    // Spec -> Planning; every card is designed (designNeeded defaults to true)
    expect(card).toMatchObject({
      stage: 'planning',
      designNeeded: true,
      workflowKey: 'code',
      workflowVersion: 6,
    });

    await p.run('Pia', planned());
    expect((await cardRow(card.id)).stage).toBe('investigate');
    await p.run('Arc', designed(card.ref));
    expect((await cardRow(card.id)).stage).toBe('build');

    await p.runAt('Bea', handoffEv(), leanAttach(SHA1), SHA1);
    let row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'pre_review', head_sha: SHA1, high_risk: false });
    expect(row.build_evidence).toMatchObject({ sha: SHA1 });
    expect(row.build_evidence.commands).toHaveLength(2);

    await p.runAt('Pre', verdict('approve'), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('review');
    // every card gets an Opus review
    const reviewStart = await p.runAt('Rex', verdict('approve'), {}, SHA1);
    expect(reviewStart.start.brief.shift.stage).toBe('review');
    expect(reviewStart.start.brief.buildEvidence).toMatchObject({ sha: SHA1 });
    row = await cardRow(card.id);
    // small and low risk: the owner approval is decided now and skipped, the server-run Test deploy follows
    expect(row).toMatchObject({
      stage: 'test_deploy',
      owner_approval_required: false,
      owner_approval_reason: 'auto_small',
    });
    // no agent works the test deploy: the dispatcher's pass decides (integration tests are off: nothing to start)
    await dispatcher().run();
    await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy to finish');
    expect((await cardRow(card.id)).test_deploy_state).toBe('skipped');
    expect((await eventsOfType('TestDeployResolved')).map((e) => e.result)).toContain('skipped');

    await p.runAt('Tess', testPass(), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('finalize');

    // even when the project flag is on (an old setting), a lean team card never auto-spawns the suite
    await q('UPDATE projects SET full_suite_after_finalize=true WHERE id=$1', [w.projectId]);
    // the owner's approval step was skipped, so Finalize does not ask again
    const out = await call('POST', `/api/cards/${card.id}/finalize`, {});
    expect(out).toMatchObject({ state: 'running', action: 'merge', deskItemId: null });
    const cmd = (await r.waitFor(
      'command',
      (f) => f.command === 'finalize.execute' && f.payload.cardId === card.id,
    )) as any;
    // the runner lands only the reviewed commit
    expect(cmd.payload.expectedSha).toBe(SHA1);
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: { ok: true, action: 'merge', mergeCommit: 'abc1234567' },
    });
    await until(async () => (await cardRow(card.id)).status === 'done', 5000, 'card finalized');
    // the lean team flow turns the automatic full suite off: nothing was spawned after the merge
    expect(
      (await q('SELECT 1 FROM cards WHERE parent_card_id=$1 AND origin=$2', [card.id, 'full_suite'])).length,
    ).toBe(0);
  });

  it('a planner works outside the dependency gate: a card whose dependency has not merged is still planned', async () => {
    await team();
    const first = await w.card({ title: 'First' });
    const second = await w.card({ title: 'Second', dependencies: [first.id] });
    expect(second.stage).toBe('planning');
    const start = await p.next('Pia');
    // the planner may take either card; the dependent one is not held back at planning
    const cards = new Set([start.brief.card.ref]);
    await p.startShift(r, start);
    await p.report(r, start.shiftId, planned());
    r.ended(start.shiftId, 'reported');
    const start2 = await p.next('Pia');
    cards.add(start2.brief.card.ref);
    expect(cards).toEqual(new Set([first.ref, second.ref]));
    await p.startShift(r, start2);
    await p.report(r, start2.shiftId, planned());
    r.ended(start2.shiftId, 'reported');
  });
});

describe('pre-review', () => {
  it('findings go back to the builder, who keeps the card (affinity); the Opus review is not spent', async () => {
    await team();
    const card = await cardInPreReview();
    await p.runAt('Pre', verdict('changes'), {}, SHA1);
    // a second builder is hired after the first handed the card off
    await w.hire('Bob', 'builder', 'junior');
    const row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'build', rework_round: 1 });
    const builder = (
      await q('SELECT agent_id FROM card_handoffs WHERE card_id=$1 AND stage=$2', [card.id, 'build'])
    )[0]!.agent_id;
    expect(row.affinity_agent_id).toBe(builder);
    expect(row.affinity_reason).toBe('review');
    // the other builder is not offered the card
    const made = await dispatcher().runPass();
    const bobTook = made.find((m) => m.cardId === card.id && m.agentId !== builder);
    expect(bobTook).toBeUndefined();
    const ev = (await eventsOfType('ChangesRequested')).find((e) => e.cardId === card.id);
    expect(ev).toMatchObject({ fromStage: 'pre_review', toStage: 'build' });
    // no Opus review round was used: the review round count only counts the Opus review
    expect(
      (
        await q(`SELECT count(*)::int AS n FROM card_handoffs WHERE card_id=$1 AND stage='review'`, [card.id])
      )[0]!.n,
    ).toBe(0);
  });

  it('the pre-review does not rate the risk: a risk call it sends (the architect report text) is not stored', async () => {
    await team();
    const card = await cardInPreReview();
    const architectText = '# Design\n\nThe architect investigated the importer and designs it so.';
    await p.runAt('Pre', verdict('approve', { riskAnalysis: architectText, qaFocus: 'x' }), {}, SHA1);
    const row = await cardRow(card.id);
    expect(row.stage).toBe('review');
    expect(row.review_risk).toBeNull();
    const handoff = (
      await q('SELECT data FROM card_handoffs WHERE card_id=$1 AND stage=$2', [card.id, 'pre_review'])
    )[0]!;
    expect(handoff.data).toEqual({ score: 4 });
    // the Opus review's own risk call is what the card keeps
    await p.runAt('Rex', verdict('approve', { riskAnalysis: 'Opus analysis' }), {}, SHA1);
    expect((await cardRow(card.id)).review_risk).toMatchObject({ level: 'low', analysis: 'Opus analysis' });
  });
});

describe('build evidence and the commit it is bound to', () => {
  it('a handoff without evidence is refused', async () => {
    await team();
    const card = await cardInBuild();
    const start = await p.next('Bea');
    await p.startShift(r, start);
    const res = await p.report(r, start.shiftId, handoffEv(null), leanAttach());
    expect(res).toMatchObject({ accepted: false });
    expect(res.error).toMatch(/evidence/);
    // a failing command is refused too, and one without a unit test run
    const failing = await p.report(
      r,
      start.shiftId,
      handoffEv({ commands: [{ kind: 'build', command: 'pnpm build', status: 'failed', result: 'boom' }] }),
      leanAttach(),
    );
    expect(failing.error).toMatch(/failed/);
    const noTest = await p.report(
      r,
      start.shiftId,
      handoffEv({ commands: [{ kind: 'build', command: 'pnpm build', status: 'passed', result: 'ok' }] }),
      leanAttach(),
    );
    expect(noTest.error).toMatch(/unit test/);
    // a stated waiver (nothing to build) is accepted
    const waived = await p.report(
      r,
      start.shiftId,
      handoffEv({ commands: [], waived: 'documentation only' }),
      leanAttach(),
    );
    expect(waived.accepted).toBe(true);
    r.ended(start.shiftId, 'reported');
    expect((await cardRow(card.id)).stage).toBe('pre_review');
  });

  it('a handoff the runner could not bind to a commit is refused', async () => {
    await team();
    await cardInBuild();
    const start = await p.next('Bea');
    await p.startShift(r, start);
    const noSha = { ...leanAttach() } as Record<string, unknown>;
    delete noSha.headSha;
    const res = await p.report(r, start.shiftId, handoffEv(), noSha);
    expect(res.accepted).toBe(false);
    expect(res.error).toMatch(/commit/);
  });

  it('a review shift that starts at another commit than the evidence sends the card back to Build', async () => {
    await team();
    const card = await cardInPreReview();
    // the branch moved (somebody committed) and was not a rebase
    const start = await p.next('Pre');
    r.accepted(start.shiftId);
    r.started(start.shiftId, {
      path: `/work/${card.ref}`,
      branchName: 'x',
      baseBranch: 'main',
      created: false,
      headSha: SHA2,
    });
    await until(async () => (await cardRow(card.id)).stage === 'build', 5000, 'the card to go back to Build');
    const row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'build', build_evidence: null, head_sha: SHA2, review_approvals: 0 });
    expect(await eventsOfType('EvidenceLapsed')).toHaveLength(1);
  });

  it('a clean rebase before review keeps the evidence: it follows the commit', async () => {
    await team();
    const card = await cardInPreReview();
    await p.runAt('Pre', verdict('approve'), {}, SHA2, { rebased: true });
    const row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'review', head_sha: SHA2 });
    expect(row.build_evidence).toMatchObject({ sha: SHA2, rebasedFrom: SHA1 });
  });

  it('a verdict for a commit other than the branch is refused', async () => {
    await team();
    const card = await cardInPreReview();
    const start = await p.next('Pre');
    await p.startShift(r, start, SHA1);
    // the head moves while the pre-reviewer reads (a late commit): the verdict is not for what will merge
    await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, SHA2]);
    const res = await p.report(r, start.shiftId, verdict('approve'));
    expect(res.accepted).toBe(false);
    expect(res.error).toMatch(/build evidence is for commit/);
    await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, SHA1]);
    await q('UPDATE shifts SET start_sha=$2 WHERE id=$1', [start.shiftId, SHA2]);
    const res2 = await p.report(r, start.shiftId, verdict('approve'));
    expect(res2.accepted).toBe(false);
    expect(res2.error).toMatch(/you read commit/);
  });
});

describe('high risk', () => {
  it('a diff on a migration path is high risk: a second Opus approval and the owner approval are required, and an agent cannot lower it', async () => {
    await team({ reviewers: ['Rex', 'Ria'] });
    const card = await cardInBuild();
    // the agent claims it is not high risk; the server computes it from the paths
    await p.runAt(
      'Bea',
      { ...handoffEv(), data: { buildEvidence: EVIDENCE, highRisk: false, high_risk: false } },
      leanAttach(SHA1, ['apps/server/migrations/2200_x.sql', 'src/a.ts'], { highRisk: false }),
      SHA1,
    );
    let row = await cardRow(card.id);
    expect(row.high_risk).toBe(true);
    expect(row.high_risk_paths).toEqual(['apps/server/migrations/2200_x.sql']);
    await p.runAt('Pre', verdict('approve'), {}, SHA1);
    // a small card, but high risk: the first approval keeps it in Review
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'review', review_approvals: 1 });
    expect(row.excluded_agent_ids).toContain((await q(`SELECT id FROM agents WHERE name='Rex'`))[0]!.id);
    // the second approval comes from the other reviewer
    const second = await p.runAt('Ria', verdict('approve'), {}, SHA1);
    expect(second.start.brief.highRisk?.labels.join(' ')).toMatch(/data and migrations/);
    row = await cardRow(card.id);
    expect(row).toMatchObject({
      stage: 'owner_approval',
      owner_approval_required: true,
      owner_approval_reason: 'high_risk',
    });
    const approvals = (await eventsOfType('ReviewApproved')).filter((e) => e.cardId === card.id);
    expect(approvals.map((e) => [e.approvalsSoFar, e.approvalsRequired])).toEqual([
      [1, 2],
      [2, 2],
    ]);
    // the project setting cannot switch it off: a high-risk change is always approved by the owner
    await call('PUT', `/api/projects/${w.projectId}/owner-approval`, { policy: 'large_or_high_risk' });
    expect((await cardRow(card.id)).owner_approval_required).toBe(true);
  });

  it('with one reviewer hired the second approval of a high-risk card may come from the same reviewer', async () => {
    await team();
    const card = await cardInBuild();
    await p.runAt('Bea', handoffEv(), leanAttach(SHA1, ['apps/server/src/auth/login.ts']), SHA1);
    await p.runAt('Pre', verdict('approve'), {}, SHA1);
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('review');
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('owner_approval');
  });

  it('a diff touching only check configuration is high risk and needs the owner approval', async () => {
    await team({ reviewers: ['Rex', 'Ria'] });
    const card = await cardInBuild();
    await p.runAt('Bea', handoffEv(), leanAttach(SHA1, ['apps/web/tsconfig.json']), SHA1);
    let row = await cardRow(card.id);
    expect(row.high_risk).toBe(true);
    expect(row.high_risk_paths).toEqual(['apps/web/tsconfig.json']);
    await p.runAt('Pre', verdict('approve'), {}, SHA1);
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    const second = await p.runAt('Ria', verdict('approve'), {}, SHA1);
    expect(second.start.brief.highRisk?.labels.join(' ')).toMatch(/check configuration/);
    row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'owner_approval', owner_approval_reason: 'high_risk' });
  });

  it('a diff with no risky path stays low: the flag is recomputed at every handoff', async () => {
    await team();
    const card = await cardInBuild();
    await p.runAt('Bea', handoffEv(), leanAttach(SHA1, ['migrations/1_x.sql']), SHA1);
    expect((await cardRow(card.id)).high_risk).toBe(true);
    await p.runAt('Pre', verdict('changes'), {}, SHA1);
    await p.runAt('Bea', handoffEv(), leanAttach(SHA2, ['src/ok.ts']), SHA2);
    expect((await cardRow(card.id)).high_risk).toBe(false);
  });
});

describe('the owner approval after the review', () => {
  async function cardAtOwnerApproval(paths = ['apps/server/src/billing/plan.ts']) {
    const card = await cardInBuild();
    await p.runAt('Bea', handoffEv(), leanAttach(SHA1, paths), SHA1);
    await p.runAt('Pre', verdict('approve'), {}, SHA1);
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    await sweep();
    return card;
  }

  it('asks the project owner with the diff, bound to the reviewed commit, and an approval moves the card to the test deploy', async () => {
    await team();
    const card = await cardAtOwnerApproval();
    let row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'owner_approval', status: 'waiting' });
    expect(row.approval).toMatchObject({ state: 'open', sha: SHA1 });
    const detail = await call('GET', `/api/cards/${card.id}`);
    expect(detail.approval.review).toMatchObject({
      sha: SHA1,
      stale: false,
      highRisk: true,
      diff: { truncated: false },
    });
    expect(detail.approval.review.evidence.commands).toHaveLength(2);
    const diff = await call('GET', `/api/cards/${card.id}/diff`);
    expect(diff).toMatchObject({ sha: SHA1, truncated: false });
    expect(diff.body).toContain('diff --git');
    await call('POST', `/api/cards/${card.id}/approval/approve`, { note: 'ok' });
    row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'test_deploy', owner_approved_sha: SHA1 });
  });

  it('is invalid after the head moves: the review is for the old commit, so nothing is approved and the card goes back to Build', async () => {
    await team();
    const card = await cardAtOwnerApproval();
    expect((await cardRow(card.id)).reviewed_sha).toBe(SHA1);
    await w.t.app.ctx.store.append([
      {
        streamId: `card:${card.id}`,
        event: {
          type: 'CardHeadObserved',
          payload: { cardId: card.id, sha: SHA2, source: 'bugfix', from: SHA1 },
        },
        actor: { kind: 'system', id: null },
        scope: { orgId: card.orgId ?? null, projectId: w.projectId, audience: 'org' },
      } as never,
    ]);
    const refused = await w.t.req('POST', `/api/cards/${card.id}/approval/approve`, {
      cookie: w.owner.cookie,
      body: {},
    });
    expect(refused.status).toBe(409);
    const row = await cardRow(card.id);
    expect(row).toMatchObject({ stage: 'build', owner_approved_sha: null, reviewed_sha: null });
    const lapsed = (await eventsOfType('EvidenceLapsed')).filter((e) => e.cardId === card.id);
    expect(lapsed).toMatchObject([{ verdict: 'review', expectedSha: SHA1, actualSha: SHA2 }]);
    const thread = (await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [card.id])).map((m) =>
      String(m.body),
    );
    expect(thread.join('\n')).toContain(`The review approved ${SHA1.slice(0, 10)}`);
  });

  it('an approval that names a commit other than the head is refused (409 approval_stale) and nothing is approved', async () => {
    await team();
    const card = await cardAtOwnerApproval();
    const body = (sha: string) => ({ cookie: w.owner.cookie, body: { sha } });
    const refused = await w.t.req('POST', `/api/cards/${card.id}/approval/approve`, body(SHA2));
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code ?? refused.body.code).toBe('approval_stale');
    expect(await cardRow(card.id)).toMatchObject({ stage: 'owner_approval', owner_approved_sha: null });
    // the commit the owner read is the head: approved, for that commit
    await call('POST', `/api/cards/${card.id}/approval/approve`, { sha: SHA1 });
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test_deploy', owner_approved_sha: SHA1 });
  });

  it('a finalize after the head moved lapses the review: nothing is merged and the card returns to Build', async () => {
    await team();
    const card = await cardAtOwnerApproval();
    await call('POST', `/api/cards/${card.id}/approval/approve`, {});
    await dispatcher().run();
    await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy');
    await p.runAt('Tess', testPass(), {}, SHA1);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'finalize', reviewed_sha: SHA1, tested_sha: SHA1 });
    // a commit lands on the branch after the review, the owner approval and the test pass
    await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, SHA2]);
    const out = await call('POST', `/api/cards/${card.id}/finalize`, {});
    expect(out).toMatchObject({ state: 'awaiting_approval', gate: 'verdict_lapsed' });
    expect(
      r.of('command').filter((c) => c.command === 'finalize.execute' && c.payload.cardId === card.id),
    ).toHaveLength(0);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', reviewed_sha: null, tested_sha: null });
    expect((await eventsOfType('EvidenceLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
      { verdict: 'review', expectedSha: SHA1, actualSha: SHA2 },
    ]);
  });

  it('a test pass is bound to the commit the test started at: the tester committing a spec does not lapse it at the next gate', async () => {
    await team();
    const card = await cardAtOwnerApproval();
    await call('POST', `/api/cards/${card.id}/approval/approve`, {});
    await dispatcher().run();
    await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy');
    // the runner reports the head after the tester's spec commit; the server has not observed SHA2 yet
    await p.runAt('Tess', testPass(), { headSha: SHA2 }, SHA1);
    expect(await cardRow(card.id)).toMatchObject({
      stage: 'finalize',
      head_sha: SHA1,
      reviewed_sha: SHA1,
      tested_sha: SHA1,
    });
    const out = await call('POST', `/api/cards/${card.id}/finalize`, {});
    expect(out.gate).toBeUndefined();
    expect((await eventsOfType('TestPassLapsed')).filter((e) => e.cardId === card.id)).toHaveLength(0);
  });

  it('a finalize after only the tested commit moved lapses the test pass: back to the test deploy', async () => {
    await team();
    const card = await cardAtOwnerApproval();
    await call('POST', `/api/cards/${card.id}/approval/approve`, {});
    await dispatcher().run();
    await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy');
    await p.runAt('Tess', testPass(), {}, SHA1);
    // the review was carried to SHA2 (a test-only move) but the test pass was not
    await q('UPDATE cards SET head_sha=$2, reviewed_sha=$2, owner_approved_sha=$2 WHERE id=$1', [
      card.id,
      SHA2,
    ]);
    const out = await call('POST', `/api/cards/${card.id}/finalize`, {});
    expect(out).toMatchObject({ gate: 'verdict_lapsed' });
    expect(
      r.of('command').filter((c) => c.command === 'finalize.execute' && c.payload.cardId === card.id),
    ).toHaveLength(0);
    expect(await cardRow(card.id)).toMatchObject({
      stage: 'test_deploy',
      tested_sha: null,
      reviewed_sha: SHA2,
    });
    expect((await eventsOfType('TestPassLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
      { testedSha: SHA1, actualSha: SHA2, toStage: 'test_deploy' },
    ]);
  });

  describe('owner approval follows the changed paths', () => {
    async function approvedAtFinalizeAfterTester(approvalDiff: Record<string, unknown> | undefined) {
      await team();
      await q('UPDATE projects SET e2e_globs=$1 WHERE id=$2', [['e2e/**'], w.projectId]);
      const card = await cardAtOwnerApproval();
      await call('POST', `/api/cards/${card.id}/approval/approve`, {});
      await dispatcher().run();
      await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy');
      // the tester commits in Test: the next shift starts at SHA2
      await p.runAt('Tess', testPass(), {}, SHA2, approvalDiff ? { approvalDiff } : {});
      expect((await cardRow(card.id)).stage).toBe('finalize');
      return card;
    }
    const diffOf = (paths: string[], over: Record<string, unknown> = {}) => ({
      from: SHA1,
      to: SHA2,
      paths,
      ...over,
    });
    const lapsedOf = async (cardId: string) =>
      (await eventsOfType('OwnerApprovalLapsed')).filter((e) => e.cardId === cardId);
    const reviewLapsedOf = async (cardId: string) =>
      (await eventsOfType('EvidenceLapsed')).filter((e) => e.cardId === cardId);
    /** Approved by the owner, then the tester's shift starts at SHA2 after a code move: the server refuses at the start. */
    async function movedInTest(approvalDiff: Record<string, unknown> | undefined, rebased = false) {
      await team();
      await q('UPDATE projects SET e2e_globs=$1 WHERE id=$2', [['e2e/**'], w.projectId]);
      const card = await cardAtOwnerApproval();
      await call('POST', `/api/cards/${card.id}/approval/approve`, {});
      await dispatcher().run();
      await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy');
      await p.startOnly('Tess', SHA2, {
        ...(approvalDiff ? { approvalDiff } : {}),
        ...(rebased ? { rebased } : {}),
      });
      await until(async () => (await cardRow(card.id)).stage === 'build', 5000, 'back to build');
      return card;
    }
    const messages = async (cardId: string) =>
      (await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [cardId])).map((m) => String(m.body));

    it.each([
      ['an E2E spec', ['e2e/login.spec.ts']],
      ['a unit test', ['apps/server/test/a.test.ts']],
      ['docs and the changelog', ['docs/USER-GUIDE.md', 'CHANGELOG.md']],
      ['a mix', ['e2e/login.spec.ts', 'apps/web/src/a.test.tsx', 'docs/a.md']],
    ])('keeps the approval when only %s changed: finalize goes ahead', async (_n, paths) => {
      const card = await approvedAtFinalizeAfterTester(diffOf(paths));
      expect(await cardRow(card.id)).toMatchObject({ head_sha: SHA2, owner_approved_sha: SHA2 });
      const lines = (await messages(card.id)).filter((m) => m.startsWith('Owner approval kept'));
      expect(lines).toEqual([
        `Owner approval kept: only tests/docs changed since ${SHA1.slice(0, 8)}: ${paths.join(', ')}`,
      ]);
      const out = await call('POST', `/api/cards/${card.id}/finalize`, {});
      expect(out.state).not.toBe('awaiting_approval');
      expect(await lapsedOf(card.id)).toHaveLength(0);
      expect((await cardRow(card.id)).stage).not.toBe('owner_approval');
    });

    it.each([
      'apps/server/src/index.ts',
      'apps/server/vitest.config.ts',
      'pnpm-lock.yaml',
      'package.json',
      '.github/workflows/ci.yml',
      'scripts/deploy.ts',
      'Dockerfile',
      'docker-compose.yml',
      'apps/server/src/db/migrations/9_x.ts',
    ])(
      'a change to %s after the review lapses the review and the approval: back to Build, named on the card',
      async (path) => {
        const card = await movedInTest(diffOf(['docs/a.md', path]));
        expect(await cardRow(card.id)).toMatchObject({ stage: 'build', head_sha: SHA2, reviewed_sha: null });
        expect(await reviewLapsedOf(card.id)).toMatchObject([
          { verdict: 'review', expectedSha: SHA1, actualSha: SHA2, codePaths: [path] },
        ]);
        const observed = (await eventsOfType('CardHeadObserved')).filter((e) => e.cardId === card.id);
        expect(observed.at(-1)).toMatchObject({
          review: { kept: false, codePaths: [path] },
          ownerApproval: { kept: false, codePaths: [path] },
        });
        const thread = (await messages(card.id)).join('\n');
        expect(thread).toContain(`The review approved ${SHA1.slice(0, 10)}`);
        expect(thread).toContain(path);
        expect((await messages(card.id)).some((m) => m.startsWith('Owner approval kept'))).toBe(false);
        expect(
          r.of('command').filter((c) => c.command === 'finalize.execute' && c.payload.cardId === card.id),
        ).toHaveLength(0);
      },
    );

    it.each([
      ['a renamed code file', ['apps/server/src/old.ts', 'docs/old.ts']],
      ['a code file under docs/', ['docs/build.ts']],
    ])('the docs exception does not carry %s past the review', async (_n, paths) => {
      const card = await movedInTest(diffOf(paths));
      expect((await cardRow(card.id)).stage).toBe('build');
      expect((await reviewLapsedOf(card.id))[0]?.codePaths).toContain(paths.at(-1));
    });

    /** Approved, tested, then the head moves to SHA2 by the given source; returns the card. */
    async function movedBy(source: 'rebase' | 'docs' | 'conflict', diff: Record<string, unknown>) {
      await team();
      await q('UPDATE projects SET e2e_globs=$1 WHERE id=$2', [['e2e/**'], w.projectId]);
      const card = await cardAtOwnerApproval();
      await call('POST', `/api/cards/${card.id}/approval/approve`, {});
      await dispatcher().run();
      await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy');
      if (source === 'rebase') {
        await p.runAt('Tess', testPass(), {}, SHA2, { rebased: true, approvalDiff: diff });
      } else {
        await p.runAt('Tess', testPass(), {}, SHA1);
        await w.hire('Wren', 'writer', 'junior');
        await q('UPDATE cards SET stage=$2 WHERE id=$1', [
          card.id,
          source === 'docs' ? 'docs' : 'merge_review',
        ]);
        dispatcher().cooldown.clear();
        await dispatcher().run();
        const report =
          source === 'docs'
            ? { kind: 'outcome', outcomeId: 'done', note: 'docs', data: {} }
            : verdict('approve');
        await p.runAt(source === 'docs' ? 'Wren' : 'Rex', report, {}, SHA2, { approvalDiff: diff });
      }
      const observed = (await eventsOfType('CardHeadObserved')).filter((e) => e.cardId === card.id);
      expect(observed.at(-1)).toMatchObject({ sha: SHA2, source });
      return card;
    }

    it.each(['rebase', 'docs', 'conflict'] as const)(
      'a %s head move with only non-code paths keeps the approval, with one thread line',
      async (source) => {
        // after the test pass (docs) a spec change would lapse the test pass: that case is tested on its own below
        const card = await movedBy(
          source,
          diffOf(source === 'docs' ? ['docs/a.md', 'CHANGELOG.md'] : ['docs/a.md', 'e2e/x.spec.ts']),
        );
        expect((await cardRow(card.id)).owner_approved_sha).toBe(SHA2);
        const lines = (await messages(card.id)).filter((m) => m.startsWith('Owner approval kept'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(
          source === 'docs' ? 'docs/a.md, CHANGELOG.md' : 'docs/a.md, e2e/x.spec.ts',
        );
        expect(await lapsedOf(card.id)).toHaveLength(0);
      },
    );

    it('a spec change after the test pass lapses the test pass, keeps the review and the approval: back to the test deploy', async () => {
      await team();
      await q('UPDATE projects SET e2e_globs=$1 WHERE id=$2', [['e2e/**'], w.projectId]);
      const card = await cardAtOwnerApproval();
      await call('POST', `/api/cards/${card.id}/approval/approve`, {});
      await dispatcher().run();
      await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy');
      await p.runAt('Tess', testPass(), {}, SHA1);
      expect((await cardRow(card.id)).tested_sha).toBe(SHA1);
      await w.hire('Wren', 'writer', 'junior');
      await q('UPDATE cards SET stage=$2 WHERE id=$1', [card.id, 'docs']);
      dispatcher().cooldown.clear();
      await dispatcher().run();
      await p.startOnly('Wren', SHA2, { approvalDiff: diffOf(['docs/a.md', 'e2e/x.spec.ts']) });
      await until(async () => (await cardRow(card.id)).stage === 'test_deploy', 5000, 'back to test deploy');
      expect(await cardRow(card.id)).toMatchObject({
        head_sha: SHA2,
        tested_sha: null,
        reviewed_sha: SHA2,
        owner_approved_sha: SHA2,
      });
      expect((await eventsOfType('TestPassLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
        {
          testedSha: SHA1,
          actualSha: SHA2,
          fromStage: 'docs',
          toStage: 'test_deploy',
          paths: ['e2e/x.spec.ts'],
        },
      ]);
      expect((await messages(card.id)).join('\n')).toContain(`The tests passed at ${SHA1.slice(0, 10)}`);
    });

    /** Tested at SHA1 by a shift that reported `reportedHead`; the docs shift then starts at `docsHead` with `diff`. */
    async function docsAfterTesterCommit(
      reportedHead: string,
      docsHead: string,
      diff: Record<string, unknown>,
    ) {
      await team();
      await q('UPDATE projects SET e2e_globs=$1 WHERE id=$2', [['e2e/**'], w.projectId]);
      const card = await cardAtOwnerApproval();
      await call('POST', `/api/cards/${card.id}/approval/approve`, {});
      await dispatcher().run();
      await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy');
      await p.runAt('Tess', testPass(), { headSha: reportedHead }, SHA1);
      expect(await cardRow(card.id)).toMatchObject({ tested_sha: SHA1, tested_head_sha: reportedHead });
      await w.hire('Wren', 'writer', 'junior');
      await q('UPDATE cards SET stage=$2 WHERE id=$1', [card.id, 'docs']);
      dispatcher().cooldown.clear();
      await dispatcher().run();
      await p.startOnly('Wren', docsHead, { approvalDiff: diff });
      return card;
    }

    it("the tester's own spec commit (the head the passing test reported) keeps the test pass at the next shift", async () => {
      const card = await docsAfterTesterCommit(SHA2, SHA2, diffOf(['e2e/x.spec.ts']));
      expect(await cardRow(card.id)).toMatchObject({
        stage: 'docs',
        head_sha: SHA2,
        tested_sha: SHA2,
        reviewed_sha: SHA2,
        owner_approved_sha: SHA2,
      });
      expect((await eventsOfType('TestPassLapsed')).filter((e) => e.cardId === card.id)).toHaveLength(0);
      expect(await lapsedOf(card.id)).toHaveLength(0);
      const observed = (await eventsOfType('CardHeadObserved')).filter((e) => e.cardId === card.id);
      expect(observed.at(-1)).toMatchObject({
        sha: SHA2,
        review: { kept: true },
        test: { kept: true, paths: ['e2e/x.spec.ts'] },
      });
      expect((await messages(card.id)).join('\n')).toContain(`Test pass kept at ${SHA2.slice(0, 10)}`);
    });

    it('a spec change by anyone else after the pass (another head than the tester reported) still lapses the test pass', async () => {
      const SHA3 = 'c3'.repeat(20);
      const card = await docsAfterTesterCommit(SHA2, SHA3, {
        from: SHA1,
        to: SHA3,
        paths: ['e2e/x.spec.ts'],
      });
      await until(async () => (await cardRow(card.id)).stage === 'test_deploy', 5000, 'back to test deploy');
      expect(await cardRow(card.id)).toMatchObject({ head_sha: SHA3, tested_sha: null, reviewed_sha: SHA3 });
      expect((await eventsOfType('TestPassLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
        { testedSha: SHA1, actualSha: SHA3, paths: ['e2e/x.spec.ts'] },
      ]);
    });

    it('a code change in the commit the passing tester reported still lapses the review: back to Build', async () => {
      const card = await docsAfterTesterCommit(
        SHA2,
        SHA2,
        diffOf(['e2e/x.spec.ts', 'apps/server/src/fix.ts']),
      );
      await until(async () => (await cardRow(card.id)).stage === 'build', 5000, 'back to build');
      expect(await cardRow(card.id)).toMatchObject({ tested_sha: null, reviewed_sha: null });
      expect(await reviewLapsedOf(card.id)).toMatchObject([
        { verdict: 'review', codePaths: ['apps/server/src/fix.ts'] },
      ]);
    });

    it('an unreadable diff to the head the passing tester reported fails closed', async () => {
      const card = await docsAfterTesterCommit(SHA2, SHA2, diffOf([], { error: 'bad object' }));
      await until(async () => (await cardRow(card.id)).stage === 'build', 5000, 'back to build');
      expect((await eventsOfType('TestPassLapsed')).filter((e) => e.cardId === card.id)).toHaveLength(0);
    });

    it('a base merge (rebase) that brings a product file after the review lapses the review: back to Build', async () => {
      const card = await movedInTest(diffOf(['docs/a.md', 'apps/server/src/other-card.ts']), true);
      expect(await reviewLapsedOf(card.id)).toMatchObject([
        { verdict: 'review', codePaths: ['apps/server/src/other-card.ts'] },
      ]);
      const observed = (await eventsOfType('CardHeadObserved')).filter((e) => e.cardId === card.id);
      expect(observed.at(-1)).toMatchObject({ source: 'rebase', ownerApproval: { kept: false } });
    });

    it('a docs head move that brings a product file after the test pass lapses the review: back to Build', async () => {
      await team();
      const card = await cardAtOwnerApproval();
      await call('POST', `/api/cards/${card.id}/approval/approve`, {});
      await dispatcher().run();
      await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy');
      await p.runAt('Tess', testPass(), {}, SHA1);
      await w.hire('Wren', 'writer', 'junior');
      await q('UPDATE cards SET stage=$2 WHERE id=$1', [card.id, 'docs']);
      dispatcher().cooldown.clear();
      await dispatcher().run();
      await p.startOnly('Wren', SHA2, {
        approvalDiff: diffOf(['docs/a.md', 'apps/server/src/other-card.ts']),
      });
      await until(async () => (await cardRow(card.id)).stage === 'build', 5000, 'back to build');
      expect(await reviewLapsedOf(card.id)).toMatchObject([
        { verdict: 'review', codePaths: ['apps/server/src/other-card.ts'] },
      ]);
      expect(
        r.of('command').filter((c) => c.command === 'finalize.execute' && c.payload.cardId === card.id),
      ).toHaveLength(0);
    });

    it('a conflict head move in the merge review that brings a product file records the lapse of the approval', async () => {
      const card = await movedBy('conflict', diffOf(['docs/a.md', 'apps/server/src/other-card.ts']));
      expect((await cardRow(card.id)).owner_approved_sha).toBe(SHA1);
      const observed = (await eventsOfType('CardHeadObserved')).filter((e) => e.cardId === card.id);
      expect(observed.at(-1)?.ownerApproval).toMatchObject({
        kept: false,
        codePaths: ['apps/server/src/other-card.ts'],
      });
    });

    it.each([
      [
        'the runner did not report the paths (a force-push the runner cannot judge)',
        undefined,
        /did not report the changed paths/,
      ],
      [
        'git could not read them (a force-push dropped the old commit)',
        diffOf([], { error: 'bad object' }),
        /could not be read: bad object/,
      ],
      ['too many paths changed', diffOf(['docs/a.md'], { truncated: true }), /more than/],
      ['the runner compared other commits', diffOf(['docs/a.md'], { to: SHA1 }), /other commits/],
    ])(
      'fails closed when %s: the review lapses and the card goes back to Build',
      async (_n, diff, reason) => {
        const card = await movedInTest(diff);
        const [lapsed] = await reviewLapsedOf(card.id);
        expect(lapsed.reason).toMatch(reason);
        expect((await messages(card.id)).join('\n')).toMatch(reason);
      },
    );
  });

  it('a small low-risk card is approved automatically; the project can ask for the owner on every card', async () => {
    await team();
    const auto = await cardInPreReview();
    await p.runAt('Pre', verdict('approve'), {}, SHA1);
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    expect(await cardRow(auto.id)).toMatchObject({ stage: 'test_deploy', owner_approval_required: false });

    const set = await call('PUT', `/api/projects/${w.projectId}/owner-approval`, { policy: 'always' });
    expect(set.project.ownerApprovalPolicy).toBe('always');
    const card = await cardInBuild({ title: 'asks every time' });
    await p.runAt('Bea', handoffEv(), leanAttach(SHA2), SHA2);
    await p.runAt('Pre', verdict('approve'), {}, SHA2);
    await p.runAt('Rex', verdict('approve'), {}, SHA2);
    expect(await cardRow(card.id)).toMatchObject({
      stage: 'owner_approval',
      owner_approval_required: true,
      owner_approval_reason: 'policy_always',
    });
    await call('PUT', `/api/projects/${w.projectId}/owner-approval`, { policy: 'large_or_high_risk' });
  });
});

describe('the diff the runner uploads', () => {
  it('is stored with the handoff and capped at 2 MB with a note', async () => {
    await team();
    const card = await cardInBuild();
    // the runner cuts at 2 MB itself; a diff just over the cap (a runner that did not) is cut by the server too
    const line = `${'+line of the diff'.padEnd(99, '.')}\n`;
    const over = `diff --git a/x b/x\n${line.repeat(Math.ceil((2 * 1024 * 1024 + 3000) / 100))}`;
    expect(Buffer.byteLength(over)).toBeGreaterThan(2 * 1024 * 1024);
    await p.runAt(
      'Bea',
      handoffEv(),
      leanAttach(SHA1, ['src/x.ts'], {
        diff: { text: over, bytes: Buffer.byteLength(over), truncated: false, base: 'origin/main' },
      }),
      SHA1,
    );
    const d = await call('GET', `/api/cards/${card.id}/diff`);
    expect(d.truncated).toBe(true);
    expect(d.bytes).toBe(Buffer.byteLength(over));
    expect(Buffer.byteLength(d.body)).toBeLessThanOrEqual(2 * 1024 * 1024 + 200);
    expect(d.body).toContain('The diff was cut here');
    // a runner that cut it already says so; the server keeps its flag and the full size
    const small = await cardInBuild({ title: 'second' });
    await p.runAt(
      'Bea',
      handoffEv(),
      leanAttach(SHA2, ['src/y.ts'], {
        diff: { text: 'diff --git a/y b/y\n+y\n', bytes: 5_000_000, truncated: true, base: 'origin/main' },
      }),
      SHA2,
    );
    const d2 = await call('GET', `/api/cards/${small.id}/diff`);
    expect(d2).toMatchObject({ truncated: true, bytes: 5_000_000 });
    // a card with no stored diff has nothing to show
    const other = await w.card({ title: 'no diff' });
    await call('GET', `/api/cards/${other.id}/diff`, undefined, 404);
  });
});

describe('groups and the Card Brief', () => {
  it('the first builder of a group keeps the rest of it; it resumes its session on the next card', async () => {
    await team();
    const a = await w.card({ title: 'Group A' });
    const b = await w.card({ title: 'Group B' });
    // the planner groups both cards and writes a Card Brief for the first
    const start = await p.next('Pia');
    await p.startShift(r, start);
    const own = start.brief.card.ref;
    const other = own === a.ref ? b.ref : a.ref;
    expect((await rpc(start.shiftId, 'card.group', { id: 'feature-x' })).ok).toBe(true);
    expect((await rpc(start.shiftId, 'card.group', { id: 'feature-x', card: other })).ok).toBe(true);
    expect(
      (await rpc(start.shiftId, 'card.brief', { text: 'Build X in module Y; watch the cache.' })).ok,
    ).toBe(true);
    // an agent that is not a planner, architect or BA cannot
    await p.report(r, start.shiftId, planned());
    r.ended(start.shiftId, 'reported');
    expect((await q('SELECT count(*)::int AS n FROM cards WHERE group_id=$1', ['feature-x']))[0]!.n).toBe(2);
    const brief = (await q('SELECT card_brief FROM cards WHERE ref=$1', [own]))[0]!.card_brief;
    expect(brief).toMatch(/Build X/);

    // both cards are planned and designed, and wait in Build
    await p.run('Pia', planned());
    await p.run('Arc', designed(a.ref));
    await p.run('Arc', designed(b.ref));
    expect(
      (await q(`SELECT count(*)::int AS n FROM cards WHERE group_id='feature-x' AND stage='build'`))[0]!.n,
    ).toBe(2);
    // the first builder to claim one of them is the group's builder
    const first = await p.next('Bea');
    await p.startShift(r, first);
    const group = (await q(`SELECT * FROM card_groups WHERE group_id='feature-x'`))[0]!;
    expect(group.builder_agent_id).toBe(first.agent.agentId);
    // another builder joins the team: the rest of the group still goes to the first one
    await w.hire('Bob', 'builder', 'junior');
    // a session id is recorded for the first shift (the runner reports it after the init message)
    r.send('shift.session', {
      shiftId: first.shiftId,
      runtimeSessionId: 'sess-group-1',
      contextTokens: 20_000,
    });
    await r.barrier();
    await p.report(r, first.shiftId, handoffEv(), leanAttach(SHA1));
    r.ended(first.shiftId, 'reported');
    await until(
      async () =>
        (await q(`SELECT 1 FROM shifts WHERE id=$1 AND status='ended'`, [first.shiftId])).length > 0,
      3000,
      'ended',
    );

    // the other builder is never offered the second card of the group, whatever the order
    const made = await dispatcher().runPass();
    const grouped = made.filter((m) => m.stage === 'build');
    for (const m of grouped) expect(m.agentId).toBe(first.agent.agentId);
    const second = await p.next('Bea');
    expect(second.brief.card.ref).not.toBe(first.brief.card.ref);
    // one sticky session moves across the per-card worktrees
    expect(second.resumeSessionId).toBe('sess-group-1');
    expect(second.resumeMessage).toMatch(/Next card of your group feature-x/);
    expect(second.brief.group?.id).toBe('feature-x');
    await p.startShift(r, second);
    await p.report(r, second.shiftId, handoffEv(), leanAttach(SHA2));
    r.ended(second.shiftId, 'reported');
  });

  it('only a planner, an architect or the BA groups cards', async () => {
    await team();
    const card = await cardInBuild();
    const start = await p.next('Bea');
    await p.startShift(r, start);
    const res = await rpc(start.shiftId, 'card.group', { id: 'nope' });
    expect(res.ok).toBe(false);
    expect(card.id).toBeTruthy();
    expect((await rpc(start.shiftId, 'card.brief', { text: 'x' })).ok).toBe(false);
  });
});

describe('a reservation only holds a card for an agent that may take it', () => {
  // Production 2026-10-19: large build cards were reserved (group builder, card affinity) for a junior builder whose
  // tiers are small only, and a small card for a senior whose tiers are large only, so every free builder was turned away.
  async function builders() {
    await team({ builders: ['Bea', 'Ben'] });
    const rows = await q(`SELECT * FROM agents WHERE name IN ('Bea','Ben') AND status='active'`);
    const bea = rows.find((a) => a.name === 'Bea')!;
    const ben = rows.find((a) => a.name === 'Ben')!;
    await q(`UPDATE agents SET permissions = permissions || '{"riskTiers":["small"]}'::jsonb WHERE id=$1`, [
      bea.id,
    ]);
    await q(`UPDATE agents SET permissions = permissions || '{"riskTiers":["large"]}'::jsonb WHERE id=$1`, [
      ben.id,
    ]);
    const caps =
      (
        await q(`SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1`, [
          ben.workstation_id,
        ])
      )[0]?.capabilities ?? [];
    const fresh = async (id: string) => (await q(`SELECT * FROM agents WHERE id=$1`, [id]))[0]!;
    const offered = async (id: string) =>
      (await candidateCards(w.t.app.ctx.pool, agentView(await fresh(id), caps), new Date())).map((c) => c.id);
    return { bea, ben, offered };
  }

  it('a large card in a group held by a small-only builder goes to a builder that may take it', async () => {
    const { bea, ben, offered } = await builders();
    const card = await cardInBuild();
    await q(`UPDATE cards SET risk_tier='large', group_id='g-tier' WHERE id=$1`, [card.id]);
    const project = (await cardRow(card.id)).project_id;
    await q(
      `INSERT INTO card_groups (project_id, group_id, builder_agent_id, until, assigned_at) VALUES ($1,'g-tier',$2, now() + interval '4 hours', now())
       ON CONFLICT (project_id, group_id) DO UPDATE SET builder_agent_id=EXCLUDED.builder_agent_id, until=EXCLUDED.until`,
      [project, bea.id],
    );
    expect(await offered(bea.id)).not.toContain(card.id);
    expect(await offered(ben.id)).toContain(card.id);
  });

  it('card affinity to an agent outside its tier does not block the others; past work never lapses it', async () => {
    const { bea, ben, offered } = await builders();
    const card = await cardInBuild();
    await q(
      `UPDATE cards SET risk_tier='small', affinity_agent_id=$2, affinity_until=now() + interval '4 hours' WHERE id=$1`,
      [card.id, ben.id],
    );
    expect(await offered(ben.id)).not.toContain(card.id);
    expect(await offered(bea.id)).toContain(card.id);
    // a valid reservation still holds: affinity to the small builder keeps the card from everyone else
    await q(`UPDATE cards SET affinity_agent_id=$2 WHERE id=$1`, [card.id, bea.id]);
    await q(
      `UPDATE agents SET permissions = permissions || '{"riskTiers":["small","large"]}'::jsonb WHERE id=$1`,
      [ben.id],
    );
    expect(await offered(ben.id)).not.toContain(card.id);
    expect(await offered(bea.id)).toContain(card.id);
    // listed by an earlier review request (a rebase conflict sent the card back to Build): at a build stage the review
    // guard does not apply, so the reservation still holds for the builder
    await q(`UPDATE cards SET excluded_agent_ids = ARRAY[$2::uuid] WHERE id=$1`, [card.id, bea.id]);
    expect(await offered(ben.id)).not.toContain(card.id);
    expect(await offered(bea.id)).toContain(card.id);
  });
});

describe('the Card Brief reaches the builder', () => {
  it('the builder brief carries the Card Brief as written', async () => {
    await team();
    const card = await w.card({ title: 'Brief card' });
    const plan = await p.next('Pia');
    await p.startShift(r, plan);
    await rpc(plan.shiftId, 'card.brief', { text: 'Use the existing queue; do not add a table.' });
    await p.report(r, plan.shiftId, planned());
    r.ended(plan.shiftId, 'reported');
    await p.run('Arc', designed(card.ref));
    const build = await p.next('Bea');
    expect(build.brief.cardBrief).toBe('Use the existing queue; do not add a table.');
  });
});

describe('a tests-only card (aom design --tests-only, BLOCKERS.md section 2)', () => {
  const testsOnly = (ref: string) => {
    const d = designed(ref);
    return { ...d, data: { ...d.data, testsOnly: true } };
  };
  const agentRow = async (name: string) =>
    (await q(`SELECT * FROM agents WHERE name=$1 AND status='active'`, [name]))[0]!;
  const offered = async (name: string) => {
    const a = await agentRow(name);
    const caps =
      (
        await q(`SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1`, [
          a.workstation_id,
        ])
      )[0]?.capabilities ?? [];
    return (await candidateCards(w.t.app.ctx.pool, agentView(a, caps), new Date())).map((c) => c.id);
  };

  it('is never offered to a builder: the tester works Build, and pre-review and review still apply', async () => {
    await team();
    const card = await w.card({ title: 'Fix the login spec' });
    await q(`UPDATE cards SET group_id='g-e2e' WHERE id=$1`, [card.id]);
    // the tester is paused while the design lands, so the candidate lists can be read before anyone claims the card
    await q(`UPDATE agents SET paused_at=now() WHERE name='Tess'`);
    await p.run('Pia', planned());
    const design = await p.run('Arc', testsOnly(card.ref));
    expect(design.res.message).toMatch(/tests-only: the tester works the build stage/);
    let row = await cardRow(card.id);
    expect(row.stage).toBe('build');
    expect(row.investigation.testsOnly).toBe(true);
    expect(await offered('Bea')).not.toContain(card.id);
    expect(await offered('Tess')).toContain(card.id);
    await q(`UPDATE agents SET paused_at=NULL WHERE name='Tess'`);

    const tess = await agentRow('Tess');
    const first = await p.runAt('Tess', handoffEv(), leanAttach(SHA1, ['e2e/login.spec.ts']), SHA1);
    expect(first.start.brief.card.id).toBe(card.id);
    expect(first.start.brief.shift.stage).toBe('build');
    expect(first.res.accepted).toBe(true);
    row = await cardRow(card.id);
    expect(row.stage).toBe('pre_review');
    // a tester never becomes the group builder
    expect(await q(`SELECT 1 FROM card_groups WHERE group_id='g-e2e'`)).toHaveLength(0);
    expect((await eventsOfType('GroupBuilderAssigned')).filter((e) => e.groupId === 'g-e2e')).toHaveLength(0);

    // changes come back to the tester, not to a builder
    await p.runAt('Pre', verdict('changes'), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('build');
    expect(await offered('Bea')).not.toContain(card.id);
    const second = await p.runAt('Tess', handoffEv(), leanAttach(SHA2, ['e2e/login.spec.ts']), SHA2);
    expect(second.start.brief.card.id).toBe(card.id);
    expect((await cardRow(card.id)).stage).toBe('pre_review');
    await p.runAt('Pre', verdict('approve'), {}, SHA2);
    expect((await cardRow(card.id)).stage).toBe('review');
    const review = await p.runAt('Rex', verdict('approve'), {}, SHA2);
    // the reviewer reviews the tester's change
    expect(review.start.brief.buildEvidence).toMatchObject({ sha: SHA2 });
    expect((await cardRow(card.id)).stage).not.toBe('review');

    const builds = await q(`SELECT DISTINCT agent_id FROM shifts WHERE card_id=$1 AND stage='build'`, [
      card.id,
    ]);
    expect(builds.map((s) => s.agent_id)).toEqual([tess.id]);
  });

  it('is refused when no tester may work the project; a later report without the flag clears it', async () => {
    await team();
    const card = await w.card({ title: 'No tester' });
    await q(`UPDATE agents SET status='retired' WHERE name='Tess'`);
    await p.run('Pia', planned());
    const refused = await p.run('Arc', testsOnly(card.ref));
    expect(refused.res.accepted).toBe(false);
    expect(refused.res.error).toMatch(/no active tester may work this project/);
    expect((await cardRow(card.id)).stage).toBe('investigate');
    const plain = await p.run('Arc', designed(card.ref));
    expect(plain.res.accepted).toBe(true);
    const row = await cardRow(card.id);
    expect(row.stage).toBe('build');
    expect(row.investigation.testsOnly).toBeUndefined();
  });
});

// last in the file: it adds an EvidenceLapsed event, which earlier tests count
describe('gate-fixes-4: a finalize refusal names its reason', () => {
  it('gate-fixes-4: finalize refused at the reviewed commit (a local-only commit in it): the runner reason on the card, back to Build', async () => {
    await team();
    const card = await cardInPreReview({ title: 'Local-only refusal' });
    await p.runAt('Pre', verdict('approve'), {}, SHA1);
    await p.runAt('Rex', verdict('approve'), {}, SHA1);
    await dispatcher().run();
    await until(async () => (await cardRow(card.id)).stage === 'test', 5000, 'test deploy to finish');
    await p.runAt('Tess', testPass(), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('finalize');
    const from = r.received.length;
    await call('POST', `/api/cards/${card.id}/finalize`, {});
    const cmd = (await r.waitFor(
      'command',
      (f) => f.command === 'finalize.execute' && f.payload.cardId === card.id,
      5000,
      from,
    )) as any;
    const reason =
      "the card branch carries 9a6c3fb51e hand commit: this commit is only on this clone's local main, not on origin (origin may have been rewritten); remove it from the card branch, or push main if it belongs there. Nothing was landed";
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: { ok: false, action: 'merge', headMoved: true, headSha: SHA1, error: reason },
    });
    await until(async () => (await cardRow(card.id)).stage === 'build', 5000, 'back to Build');
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [card.id]);
    const text = msgs.map((m) => String(m.body)).join('\n');
    expect(text).toContain(`The reviewed commit ${SHA1.slice(0, 10)} was not landed: ${reason}`);
    expect(text).not.toMatch(/but [0-9a-f]{10} was reviewed/);
  });
});
