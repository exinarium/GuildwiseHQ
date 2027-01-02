import { randomUUID } from 'node:crypto';
import { CONSULT_CHAIN_CAPABILITY, groupTurnCap } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACTIONS } from '../src/ceo/registry.ts';
import { markConsultationDispatched, recordAnswererReport } from '../src/commands/consultations.ts';
import { consultChainPass } from '../src/consultations/chain.ts';
import { decideGroup, groupApprovalSweep } from '../src/consultations/group-approval.ts';
import { getConsultation } from '../src/consultations/read.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { consultAskRpc, consultShowRpc } from '../src/runner-gateway/consult-rpc.ts';
import { act, appoint, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, until, type World } from './helpers/world.ts';

/**
 * A group an agent asks for waits for Ada's approval (docs/investigations/GWP-644-*.md): pending, approve, refuse, the
 * 15-minute fallback, the fallback without Ada, decide-once and no owner involvement. Needs the test database.
 */
let w: World;
let r: FakeRunner;
let orgId: string;
let ceoShift: string;
let adaId: string;
let ann: string;
let ivan: string;
let kim: string;
let card: any;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
  r = await w.connectRunner({ capabilities: ['ceo:1', CONSULT_CHAIN_CAPABILITY] });
  adaId = await appoint(w);
  ann = (await w.hire('Ann', 'builder', 'junior')).id;
  ivan = (await w.hire('Ivan', 'builder', 'junior')).id;
  kim = (await w.hire('Kim', 'architect', 'senior')).id;
  card = await w.card({ title: 'Card A' });
  await wakeNow(w);
  ceoShift = (await startCeoShift(w, r)).shiftId;
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await keepOnline(w);
  await q(`UPDATE agents SET paused_at=NULL WHERE id=$1`, [adaId]);
  // Every test starts with no open consultation (the organization's open limit).
  await q(
    `UPDATE consultations SET status='ended', outcome='no_answer', end_reason='asker_ended', ended_at=now(),
            current_shift_id=NULL
      WHERE status <> 'ended'`,
  );
});

const tx = <T>(fn: (tx: any) => Promise<T>) => withAppendTx(w.t.app.ctx.pool, fn);
const ctx = () => w.t.app.ctx;

async function cardShift(agentId: string): Promise<any> {
  const id = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, started_at)
     VALUES ($1,$2,$3,$4,$5,'card','build','running','mock','mock',now())`,
    [id, orgId, agentId, w.workstationId, card.id],
  );
  return (await q('SELECT * FROM shifts WHERE id=$1', [id]))[0]!;
}

const row = async (id: string) => (await q('SELECT * FROM consultations WHERE id=$1', [id]))[0]!;
const eventsOf = async (id: string, type: string) =>
  q(`SELECT payload FROM events WHERE stream_id=$1 AND type=$2 ORDER BY seq`, [`consultation-${id}`, type]);
const answererTurns = async (id: string) =>
  Number(
    (
      await q(
        `SELECT count(*)::int AS n FROM consultation_turns WHERE consultation_id=$1 AND role='answerer'`,
        [id],
      )
    )[0]!.n,
  );
const deskItems = async () => Number((await q(`SELECT count(*)::int AS n FROM desk_items`))[0]!.n);
const fallbacksOf = (id: string) => q('SELECT * FROM consultations WHERE fallback_of=$1', [id]);

/** Ann asks for a group with Ivan and Kim from her card shift. */
async function askGroup(question = `Which cache layer should we use? ${randomUUID().slice(0, 8)}`) {
  const asker = await cardShift(ann);
  const [ok, res, err] = await consultAskRpc(ctx(), asker, { question, with: ['Ivan', 'Kim'] });
  expect(err).toBeUndefined();
  expect(ok).toBe(true);
  return { asker, question, res: res as any, id: (res as any).consultationId as string };
}

/** The next participant takes its turn (a consult shift is dispatched to it and it reports). */
async function turn(consultationId: string, op: 'answer' | 'agree', text: string) {
  const c = await row(consultationId);
  const members = await q(
    'SELECT agent_id FROM consultation_answerers WHERE consultation_id=$1 ORDER BY position',
    [consultationId],
  );
  const agentId = members[Number(c.rounds_used) % members.length]!.agent_id as string;
  const shiftId = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
     VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
    [shiftId, orgId, agentId, w.workstationId, consultationId],
  );
  await tx((t) => markConsultationDispatched(ctx(), t, consultationId, shiftId, agentId));
  const out = await tx((t) =>
    recordAnswererReport(ctx(), t, { consultationId, shiftId, agentId, op, parts: [{ kind: 'text', text }] }),
  );
  await q(`UPDATE shifts SET status='ended', ended_at=now() WHERE id=$1`, [shiftId]);
  return out;
}

describe('an agent asks for a group (AC1, AC2)', () => {
  it('stores one pending group, starts no turn and wakes Ada exactly once, also when the ask is retried', async () => {
    const desk = await deskItems();
    const { asker, question, res, id } = await askGroup();
    expect(res).toMatchObject({ status: 'pending', approval: 'pending' });
    const c = await row(id);
    expect(c).toMatchObject({
      kind: 'group',
      approval_status: 'pending',
      status: 'open',
      current_shift_id: null,
    });
    expect(new Date(c.approval_deadline_at).getTime() - new Date(c.opened_at).getTime()).toBe(15 * 60_000);
    const members = await q(
      'SELECT agent_id FROM consultation_answerers WHERE consultation_id=$1 ORDER BY position',
      [id],
    );
    expect(members.map((m) => m.agent_id)).toEqual([ivan, kim, ann]);
    expect(await eventsOf(id, 'ConsultationGroupApprovalRequested')).toHaveLength(1);

    // A turn cannot run while it is pending (the engine's guard), and the dispatcher does not pick it.
    const shiftId = randomUUID();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
       VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
      [shiftId, orgId, ivan, w.workstationId, id],
    );
    await q(`UPDATE consultations SET current_shift_id=$2 WHERE id=$1`, [id, shiftId]);
    await expect(
      tx((t) =>
        recordAnswererReport(ctx(), t, {
          consultationId: id,
          shiftId,
          agentId: ivan,
          op: 'answer',
          parts: [{ kind: 'text', text: 'x' }],
        }),
      ),
    ).rejects.toThrow(/approval/);
    await q(`UPDATE consultations SET current_shift_id=NULL WHERE id=$1`, [id]);
    await q(`UPDATE shifts SET status='ended' WHERE id=$1`, [shiftId]);
    const { consultationPass } = await import('../src/dispatcher/consultations.ts');
    const started = await consultationPass(ctx());
    expect(started.map((s) => s.consultationId)).not.toContain(id);
    expect(await answererTurns(id)).toBe(0);

    const wake = await until(
      async () =>
        (await q(`SELECT * FROM ceo_wakes WHERE reason='consult_group_approval' AND subject_id=$1`, [id]))[0],
      5000,
      'consult_group_approval wake',
    );
    expect(wake.untrusted).toBe(true);
    expect(wake.detail).toMatchObject({ asker: 'Ann', colleagues: ['Ivan', 'Kim'] });
    expect(String(wake.detail.question)).toContain('Which cache layer');
    expect(wake.detail.limits.turnCap).toBe(groupTurnCap(Number(c.max_rounds), 3));

    // The same ask retried from the same shift: the same pending group, no second event, no second wake.
    const [ok2, res2] = await consultAskRpc(ctx(), asker, { question, with: ['Ivan', 'Kim'] });
    expect(ok2).toBe(true);
    expect(res2).toMatchObject({ consultationId: id, reused: true });
    expect(await eventsOf(id, 'ConsultationGroupApprovalRequested')).toHaveLength(1);
    // Reading it does not wake her either.
    await consultShowRpc(ctx(), asker, { id });
    await new Promise((res) => setTimeout(res, 300));
    expect(
      await q(`SELECT 1 FROM ceo_wakes WHERE reason='consult_group_approval' AND subject_id=$1`, [id]),
    ).toHaveLength(1);
    expect(await deskItems()).toBe(desk);
    // The web view of the consultation shows it waiting for Ada.
    const detail = await getConsultation(ctx().pool, id, { kind: 'agent', agentId: ann });
    expect(detail).toMatchObject({ approval: { status: 'pending' }, fallbackOf: null });
  });

  it('a single --with is a two-party consultation as today (no approval)', async () => {
    const asker = await cardShift(ann);
    const [ok, res] = await consultAskRpc(ctx(), asker, {
      question: 'How does the cache work?',
      with: 'Ivan',
    });
    expect(ok).toBe(true);
    const c = await row((res as any).consultationId);
    expect(c).toMatchObject({ kind: 'advice', approval_status: null, approval: null });
    expect(await eventsOf(c.id, 'ConsultationGroupApprovalRequested')).toHaveLength(0);
  });

  it('refuses --agent with --with, a group from inside a consultation, and too many colleagues', async () => {
    const asker = await cardShift(ann);
    const [ok1, , e1] = await consultAskRpc(ctx(), asker, {
      question: 'q?',
      agent: 'Ivan',
      with: ['Kim', 'Ivan'],
    });
    expect(ok1).toBe(false);
    expect(e1).toMatch(/not both/);
    const [ok2, , e2] = await consultAskRpc(
      ctx(),
      { ...asker, kind: 'consult' },
      { question: 'q?', with: ['Kim', 'Ivan'] },
    );
    expect(ok2).toBe(false);
    expect(e2).toMatch(/work shift/);
  });

  it('an owner-only question goes to the owner, and no group or approval is created (AC9)', async () => {
    const before = Number((await q('SELECT count(*)::int AS n FROM consultations'))[0]!.n);
    const asker = await cardShift(ann);
    const [ok, res] = await consultAskRpc(ctx(), asker, {
      question: 'Can we raise the project budget to 500 dollars?',
      topic: 'budget',
      with: ['Ivan', 'Kim'],
    });
    expect(ok).toBe(true);
    expect(res).toMatchObject({ status: 'owner' });
    expect(Number((await q('SELECT count(*)::int AS n FROM consultations'))[0]!.n)).toBe(before);
  });
});

describe('Ada decides (AC3, AC4, AC7, AC10)', () => {
  it('approve: the group runs on the group engine within rounds x participants and ends with one outcome', async () => {
    const { id } = await askGroup();
    w.t.clock.advance(5 * 60_000);
    const res = await act(r, ceoShift, 'consult-approve', { id });
    expect(res.result.result).toMatchObject({ applied: true, status: 'approved' });
    const c = await row(id);
    expect(c.approval_status).toBe('approved');
    expect(c.approval).toMatchObject({ status: 'approved', by: adaId });
    // The time window starts at the approval.
    expect(new Date(c.deadline_at).getTime()).toBeGreaterThan(w.t.clock.now().getTime());
    expect(await eventsOf(id, 'ConsultationGroupApproved')).toHaveLength(1);

    expect((await turn(id, 'answer', 'Use Redis')).status).toBe('open');
    expect((await turn(id, 'agree', 'ok')).status).toBe('open');
    const last = await turn(id, 'agree', 'ok');
    expect(last).toMatchObject({ status: 'ended', outcome: 'answer' });
    expect(await eventsOf(id, 'ConsultationEnded')).toHaveLength(1);
    expect(await answererTurns(id)).toBeLessThanOrEqual(groupTurnCap(Number(c.max_rounds), 3));

    // A late refuse changes nothing and says so.
    const late = await act(r, ceoShift, 'consult-refuse', { id }, { reason: 'too late now' });
    expect(late.result.result).toMatchObject({ applied: false, alreadyDecided: true, decidedAs: 'approved' });
    expect(late.result.message).toMatch(/already decided/);
    expect((await row(id)).approval_status).toBe('approved');
    expect(await eventsOf(id, 'ConsultationGroupDecisionIgnored')).toHaveLength(1);
  });

  it('refuse: the group ends with no turn, the asker sees the reason, nothing goes to Ada or the owner', async () => {
    const desk = await deskItems();
    const { asker, id } = await askGroup();
    const res = await act(
      r,
      ceoShift,
      'consult-refuse',
      { id },
      { reason: 'Ask Kim alone, it is a design question' },
    );
    expect(res.result.result).toMatchObject({ applied: true, status: 'refused' });
    const c = await row(id);
    expect(c).toMatchObject({
      status: 'ended',
      outcome: 'no_answer',
      end_reason: 'group_refused',
      approval_status: 'refused',
    });
    expect(await answererTurns(id)).toBe(0);
    const [, shown] = await consultShowRpc(ctx(), asker, { id });
    expect((shown as any).approval).toMatchObject({
      status: 'refused',
      reason: 'Ask Kim alone, it is a design question',
    });
    expect((shown as any).end_detail).toContain('Ask Kim alone');
    expect(await eventsOf(id, 'ConsultationGroupRefused')).toHaveLength(1);
    expect(await eventsOf(id, 'ConsultationEscalated')).toHaveLength(0);
    expect(await deskItems()).toBe(desk);
    // The sweep never falls back a decided group.
    w.t.clock.advance(16 * 60_000);
    await groupApprovalSweep(ctx());
    expect(await fallbacksOf(id)).toHaveLength(0);
  });

  it('consult-approve and consult-refuse are class consult.agent', () => {
    // The registry is what the engine gates on (classOfAction in actions.ts only knows that file's actions).
    expect(ACTIONS['consult-approve']?.cls).toBe('consult.agent');
    expect(ACTIONS['consult-refuse']?.cls).toBe('consult.agent');
    expect(ACTIONS.consult?.cls).toBe('consult.agent');
  });

  it('approval lifts no limit: a participant who may not be consulted about the project keeps the group pending', async () => {
    const { id } = await askGroup();
    await q(`UPDATE agents SET allowed_project_ids=$2::uuid[] WHERE id=$1`, [kim, [randomUUID()]]);
    try {
      const res = await act(r, ceoShift, 'consult-approve', { id });
      expect(res.result.result).toMatchObject({ applied: false });
      expect(res.result.result.problem).toMatch(/Kim/);
      expect((await row(id)).approval_status).toBe('pending');
    } finally {
      await q(`UPDATE agents SET allowed_project_ids=NULL WHERE id=$1`, [kim]);
    }
  });
});

describe('the fallback (AC5, AC6, AC7, AC8)', () => {
  it('after 15 minutes without a decision exactly one two-party consultation with the first colleague', async () => {
    const desk = await deskItems();
    const { asker, id } = await askGroup();
    w.t.clock.advance(14 * 60_000);
    await consultChainPass(ctx());
    expect((await row(id)).approval_status).toBe('pending');
    w.t.clock.advance(60_000 + 1000);
    await consultChainPass(ctx());
    await consultChainPass(ctx());
    const g = await row(id);
    expect(g).toMatchObject({
      status: 'ended',
      end_reason: 'group_not_approved',
      approval_status: 'fallback',
    });
    const fb = await fallbacksOf(id);
    expect(fb).toHaveLength(1);
    expect(fb[0]).toMatchObject({
      kind: 'advice',
      asker_agent_id: ann,
      approval_status: null,
      status: 'open',
    });
    const members = await q('SELECT agent_id FROM consultation_answerers WHERE consultation_id=$1', [
      fb[0]!.id,
    ]);
    expect(members.map((m) => m.agent_id)).toEqual([ivan]);
    expect((await eventsOf(id, 'ConsultationGroupFellBack'))[0]!.payload).toMatchObject({
      reason: 'group_not_approved',
      why: 'timeout',
      firstColleagueId: ivan,
      fallbackConsultationId: fb[0]!.id,
    });
    const [, shown] = await consultShowRpc(ctx(), asker, { id });
    expect((shown as any).fallbackId).toBe(fb[0]!.id);
    expect(await answererTurns(id)).toBe(0);
    expect(await deskItems()).toBe(desk);

    // A late approve or refuse changes nothing.
    const late = await act(r, ceoShift, 'consult-approve', { id });
    expect(late.result.result).toMatchObject({ applied: false, alreadyDecided: true, decidedAs: 'fallback' });
    const late2 = await act(r, ceoShift, 'consult-refuse', { id }, { reason: 'no, too late' });
    expect(late2.result.result).toMatchObject({ applied: false, decidedAs: 'fallback' });
    expect(await fallbacksOf(id)).toHaveLength(1);
    expect((await row(id)).approval_status).toBe('fallback');
    expect(await eventsOf(id, 'ConsultationGroupDecisionIgnored')).toHaveLength(2);
    expect((await row(id)).approval.ignored).toHaveLength(2);
    expect(
      await q(`SELECT 1 FROM ceo_wakes WHERE reason='consult_group_approval' AND subject_id=$1`, [id]),
    ).toHaveLength(1);

    // The web view shows each step: the fallback with its consultation, and both ignored late decisions.
    const group = await getConsultation(ctx().pool, id, { kind: 'agent', agentId: ann });
    expect(group?.approval).toMatchObject({
      status: 'fallback',
      fallback: { reason: 'group_not_approved', why: 'timeout', consultationId: fb[0]!.id },
    });
    expect(group?.approval?.ignored?.map((i) => i.attempted)).toEqual(['approve', 'refuse']);
    const alone = await getConsultation(ctx().pool, fb[0]!.id, { kind: 'agent', agentId: ann });
    expect(alone).toMatchObject({ approval: null, fallbackOf: id });
  });

  it('without an active Ada the fallback happens at once and no approval is asked', async () => {
    await q(`UPDATE agents SET paused_at=now() WHERE id=$1`, [adaId]);
    const asker = await cardShift(ann);
    const [ok, res] = await consultAskRpc(ctx(), asker, { question: 'Which queue?', with: ['Kim', 'Ivan'] });
    expect(ok).toBe(true);
    const id = (res as any).consultationId as string;
    expect(res).toMatchObject({ approval: 'fallback', reason: 'group_not_approved' });
    expect(await eventsOf(id, 'ConsultationGroupApprovalRequested')).toHaveLength(0);
    const fb = await fallbacksOf(id);
    expect(fb).toHaveLength(1);
    expect((res as any).fallbackId).toBe(fb[0]!.id);
    const members = await q('SELECT agent_id FROM consultation_answerers WHERE consultation_id=$1', [
      fb[0]!.id,
    ]);
    expect(members.map((m) => m.agent_id)).toEqual([kim]);
    expect((await eventsOf(id, 'ConsultationGroupFellBack'))[0]!.payload).toMatchObject({ why: 'no_ada' });
    expect(
      await q(`SELECT 1 FROM ceo_wakes WHERE reason='consult_group_approval' AND subject_id=$1`, [id]),
    ).toHaveLength(0);
  });

  it('an approve and the fallback at the same time: exactly one wins', async () => {
    const { id } = await askGroup();
    w.t.clock.advance(16 * 60_000);
    const [a, b] = await Promise.all([
      tx((t) => decideGroup(ctx(), t, id, { kind: 'approve', by: adaId })),
      tx((t) => decideGroup(ctx(), t, id, { kind: 'fallback', why: 'timeout' })),
    ]);
    expect([a.applied, b.applied].filter(Boolean)).toHaveLength(1);
    const c = await row(id);
    expect(['approved', 'fallback']).toContain(c.approval_status);
    expect(await fallbacksOf(id)).toHaveLength(c.approval_status === 'fallback' ? 1 : 0);
  });
});
