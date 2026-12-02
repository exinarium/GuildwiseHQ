import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildFloorDigest } from '../src/ceo/digest.ts';
import { mergeGate } from '../src/commands/finalize.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember } from './helpers/members.ts';
import { cardRow, DIFF_LARGE, eventsOfType, hireTeam, pipeline, testPass } from './helpers/pipeline.ts';
import { resealSessions } from './helpers/sessions.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const HIGH = { level: 'high', analysis: 'touches the login', qaFocus: [] };
const setHighRisk = (required: boolean, cookie = w.owner.cookie) =>
  w.t.req('PUT', `/api/projects/${w.projectId}/high-risk-approval`, { cookie, body: { required } });
const setLarge = (on: boolean, cookie = w.owner.cookie) =>
  w.t.req('PUT', `/api/projects/${w.projectId}/merge-policy`, {
    cookie,
    body: { mergeLargeWithoutApproval: !on },
  });
const project = (cookie = w.owner.cookie) =>
  ok<any>(w.t.req('GET', `/api/projects/${w.projectId}`, { cookie }));
const reset = async () => {
  await freshState();
  await q(
    `UPDATE projects SET merge_large_without_approval=false, owner_approval_high_risk=true,
            owner_approval_high_risk_changed_by=NULL, owner_approval_high_risk_changed_at=NULL WHERE id=$1`,
    [w.projectId],
  );
};
/** Makes the user's step-up proof stale (as after the step-up window). */
const staleProof = async (userId: string) => {
  await q(`UPDATE auth_sessions SET second_factor_at = NULL WHERE user_id=$1`, [userId]);
  await resealSessions(w.t.app.ctx, userId);
};

describe('owner approval switches: the setting', () => {
  it('both switches are on when nothing is stored', async () => {
    await reset();
    const d = await project();
    expect(d.project.ownerApprovalHighRisk).toBe(true);
    expect(d.project.mergeLargeWithoutApproval).toBe(false);
    expect(d.project.ownerApprovalHighRiskChanged).toBeNull();
    expect((await q('SELECT owner_approval_high_risk FROM projects WHERE id=$1', [w.projectId]))[0]).toEqual({
      owner_approval_high_risk: true,
    });
  });

  it('turning high risk off without a fresh step-up is refused and nothing is recorded; with one it is an audited event', async () => {
    await reset();
    const before = (await eventsOfType('ProjectHighRiskApprovalChanged')).length;
    await staleProof(w.owner.id);
    const refused = await setHighRisk(false);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('step_up_required');
    expect(await eventsOfType('ProjectHighRiskApprovalChanged')).toHaveLength(before);
    expect((await project()).project.ownerApprovalHighRisk).toBe(true);

    const cookie = await w.t.login(w.owner.email);
    const off = await ok<any>(setHighRisk(false, cookie));
    expect(off.project.ownerApprovalHighRisk).toBe(false);
    expect(off.project.ownerApprovalHighRiskChanged).toMatchObject({
      byName: expect.any(String),
      at: expect.any(String),
    });
    const events = await eventsOfType('ProjectHighRiskApprovalChanged');
    expect(events).toHaveLength(before + 1);
    expect(events.at(-1)).toMatchObject({
      projectId: w.projectId,
      required: false,
      previous: true,
      changedBy: w.owner.id,
      stepUpAt: expect.any(String),
    });

    // unchanged: nothing recorded
    await ok(setHighRisk(false, cookie));
    expect(await eventsOfType('ProjectHighRiskApprovalChanged')).toHaveLength(before + 1);

    // back on: no step-up needed, still recorded
    await staleProof(w.owner.id);
    const on = await ok<any>(setHighRisk(true, cookie));
    expect(on.project.ownerApprovalHighRisk).toBe(true);
    expect((await eventsOfType('ProjectHighRiskApprovalChanged')).at(-1)).toMatchObject({
      required: true,
      previous: false,
      changedBy: w.owner.id,
    });
    expect((await eventsOfType('ProjectHighRiskApprovalChanged')).at(-1).stepUpAt).toBeUndefined();
    w.owner.cookie = await w.t.login(w.owner.email);
  });

  it('the history shows both switches with old and new value, who and when', async () => {
    await reset();
    await ok(setHighRisk(false));
    await ok(setLarge(false));
    await ok(setHighRisk(true));
    const d = await project();
    expect(d.ownerApprovalHistory.slice(0, 3)).toEqual([
      { setting: 'high_risk', from: false, to: true, byName: expect.any(String), at: expect.any(String) },
      { setting: 'large', from: true, to: false, byName: expect.any(String), at: expect.any(String) },
      { setting: 'high_risk', from: true, to: false, byName: expect.any(String), at: expect.any(String) },
    ]);
    expect((await eventsOfType('ProjectMergePolicyChanged')).at(-1)).toMatchObject({
      mergeLargeWithoutApproval: true,
      previous: false,
    });
  });

  it('only the project owner can change either switch: a manager and an organization admin get 403', async () => {
    await reset();
    const manager = await addMember(w, 'mgr');
    expect((await setHighRisk(false, manager.cookie)).status).toBe(403);
    expect((await setHighRisk(false, manager.cookie)).body.error.code).toBe('forbidden');
    expect((await setLarge(false, manager.cookie)).status).toBe(403);
    // an organization admin who is not the project owner
    const admin = await addMember(w, 'orgadmin');
    await q(`UPDATE org_members SET role='admin' WHERE user_id=$1 AND org_id=$2`, [admin.id, w.owner.id]);
    expect((await setHighRisk(false, admin.cookie)).status).toBe(403);
    expect((await setLarge(false, admin.cookie)).status).toBe(403);
    const d = await project();
    expect(d.project.ownerApprovalHighRisk).toBe(true);
    expect(d.project.mergeLargeWithoutApproval).toBe(false);
  });
});

describe('owner approval switches: the merge gate (workflows without the approval step)', () => {
  const gate = async (kind: { high?: boolean; large?: boolean }, sw: { high: boolean; large: boolean }) => {
    await q('UPDATE projects SET owner_approval_high_risk=$2, merge_large_without_approval=$3 WHERE id=$1', [
      w.projectId,
      sw.high,
      !sw.large,
    ]);
    const card = {
      project_id: w.projectId,
      workflow_version_id: null,
      risk_tier: kind.large ? 'large' : 'small',
      review_risk: kind.high ? HIGH : null,
    };
    return mergeGate(w.t.app.ctx.pool, card, 'merge');
  };

  it('follows the switches for every kind of card', async () => {
    await reset();
    const rows: [{ high?: boolean; large?: boolean }, boolean, boolean, string][] = [
      [{}, false, false, 'none'],
      [{ high: true }, true, true, 'approval'],
      [{ high: true }, true, false, 'approval'],
      [{ high: true }, false, true, 'waived_high_risk'],
      [{ large: true }, true, true, 'approval'],
      [{ large: true }, true, false, 'waived'],
      [{ large: true }, false, true, 'approval'],
      [{ high: true, large: true }, true, true, 'approval'],
      [{ high: true, large: true }, false, true, 'approval'],
      [{ high: true, large: true }, true, false, 'approval'],
      [{ high: true, large: true }, false, false, 'waived_high_risk'],
    ];
    for (const [kind, high, large, want] of rows)
      expect(await gate(kind, { high, large }), JSON.stringify([kind, high, large])).toBe(want);
  });

  it('an agent set to ask before its work lands still waits whatever the switches say', async () => {
    await reset();
    await hireTeam(w, { reviewers: ['Rex'] });
    const [bea] = await q(`SELECT id FROM agents WHERE name='Bea'`);
    const { builderGatedForLanding } = await import('../src/commands/finalize.ts');
    await q(
      'UPDATE projects SET owner_approval_high_risk=false, merge_large_without_approval=true WHERE id=$1',
      [w.projectId],
    );
    const card = {
      project_id: w.projectId,
      workflow_version_id: null,
      risk_tier: 'large',
      review_risk: HIGH,
      original_builder_agent_id: bea!.id,
      last_agent_id: null,
    };
    await q(
      `INSERT INTO agent_action_gates (agent_id, org_id, action_class, set_at) VALUES ($1, $2, 'merge_push', now())`,
      [bea!.id, w.owner.id],
    );
    try {
      expect(await builderGatedForLanding(w.t.app.ctx.pool, card)).toBe(true);
      expect(await mergeGate(w.t.app.ctx.pool, card, 'merge')).toBe('approval');
    } finally {
      await q(`DELETE FROM agent_action_gates WHERE agent_id=$1`, [bea!.id]);
    }
  });

  it('with high risk off a reviewer-rated high-risk merge skips the desk, is marked and is listed in the daily report', async () => {
    await reset();
    await hireTeam(w, { reviewers: ['Rex', 'Ria'] });
    const card = await w.card({ title: 'Login rework' });
    const outcome = (id: string, data = {}) => ({ kind: 'outcome', outcomeId: id, note: 'ok', data });
    await p.run('Bea', outcome('handoff'), DIFF_LARGE);
    await p.run('Rex', outcome('approve', { score: 4 }));
    await p.run('Ria', outcome('approve', { score: 4 }));
    await p.run('Tess', testPass());
    expect((await cardRow(card.id)).stage).toBe('finalize');
    await q(`UPDATE cards SET risk_tier='small', review_risk=$2::jsonb WHERE id=$1`, [
      card.id,
      JSON.stringify(HIGH),
    ]);

    // on (default): the merge waits for the desk
    let d = await ok<any>(w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie }));
    expect(d.testing.finalize.requiresApproval).toBe(true);

    await ok(setHighRisk(false));
    d = await ok<any>(w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie }));
    expect(d.testing.finalize).toMatchObject({ requiresApproval: false, approvalReason: null });
    const from = r.received.length;
    const out = await ok<any>(
      w.t.req('POST', `/api/cards/${card.id}/finalize`, { cookie: w.owner.cookie, body: {} }),
    );
    expect(out).toMatchObject({ state: 'running', deskItemId: null });
    const req = (await eventsOfType('FinalizeRequested')).filter((e) => e.cardId === card.id).at(-1);
    expect(req).toMatchObject({ withoutApproval: true, waiver: 'high_risk' });
    expect(await cardRow(card.id)).toMatchObject({
      owner_approval_required: false,
      owner_approval_reason: 'waived_high_risk',
    });
    d = await ok<any>(w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie }));
    expect(d.activity.map((a: any) => [a.kind, a.summary])).toContainEqual([
      'merge_policy',
      'High-risk change merged without owner approval (project setting)',
    ]);
    const cmd = await r.waitFor('command', (f) => f.command === 'finalize.execute', 5000, from);
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: { ok: true, action: 'merge', mergeCommit: 'abc1234567890' },
    });
    await until(async () => (await cardRow(card.id)).status === 'done', 3000, 'merged');

    const digest = await buildFloorDigest(w.t.app.ctx.pool, w.owner.id, w.t.clock.now(), '2026-12-02');
    expect(digest.highRiskWithoutApproval).toEqual([
      {
        ref: card.ref,
        title: 'Login rework',
        projectKey: expect.any(String),
        categories: ['rated high by the reviewer'],
        landed: 'abc1234567',
        at: expect.any(String),
      },
    ]);
    expect(digest.highRiskApprovalOff).toEqual([
      expect.objectContaining({ byName: expect.any(String), at: expect.any(String) }),
    ]);

    // switched back on: the warning goes; a card finished with the approval is not listed
    await ok(setHighRisk(true));
    await q(`UPDATE cards SET owner_approval_reason=NULL WHERE id=$1`, [card.id]);
    const after = await buildFloorDigest(w.t.app.ctx.pool, w.owner.id, w.t.clock.now(), '2026-12-02');
    expect(after.highRiskApprovalOff).toEqual([]);
    expect(after.highRiskWithoutApproval).toEqual([]);
  });

  it('the digest lists the path categories of a waived card', async () => {
    await reset();
    const c = await w.card({ title: 'Migration' });
    await q(
      `UPDATE cards SET status='done', stage='done', finalized_at=$2, owner_approval_reason='waived_high_risk',
              high_risk_paths=$3, finalize_result=$4::jsonb WHERE id=$1`,
      [
        c.id,
        w.t.clock.now(),
        JSON.stringify(['apps/server/migrations/9999_x.sql']),
        JSON.stringify({ prUrl: 'https://example.test/pr/1' }),
      ],
    );
    const d = await buildFloorDigest(w.t.app.ctx.pool, w.owner.id, w.t.clock.now(), '2026-12-02');
    expect(d.highRiskWithoutApproval.find((m) => m.ref === c.ref)).toMatchObject({
      categories: ['data and migrations'],
      landed: 'https://example.test/pr/1',
    });
  });
});
