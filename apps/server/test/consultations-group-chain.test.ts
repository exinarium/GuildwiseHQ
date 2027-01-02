import { randomUUID } from 'node:crypto';
import { CONSULT_CHAIN_CAPABILITY, groupTurnCap, QUESTION_TOPICS, streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { markConsultationDispatched, recordAnswererReport } from '../src/commands/consultations.ts';
import {
  applyQuestionReport,
  escalateEvents,
  isOwnerOnlyItem,
  nextRoute,
} from '../src/commands/escalation.ts';
import { startColleagueStep } from '../src/consultations/chain.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { act, appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * Group consultations Ada opens, the colleague → Ada → owner chain with an active Ada, the card-question router and
 * owner-only answers (docs/investigations/GWP-615-*.md 4.3 to 4.6). Needs the test database.
 */
let w: World;
let r: FakeRunner;
let orgId: string;
let ceoShift: string;
let adaId: string;
let ann: string;
let ivan: string;
let kim: string;
let cardA: any;
let cardB: any;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
  r = await w.connectRunner({ capabilities: ['ceo:1', CONSULT_CHAIN_CAPABILITY] });
  adaId = await appoint(w);
  ann = (await w.hire('Ann', 'builder', 'junior')).id;
  ivan = (await w.hire('Ivan', 'builder', 'junior')).id;
  kim = (await w.hire('Kim', 'architect', 'senior')).id;
  cardA = await w.card({ title: 'Card A' });
  cardB = await w.card({ title: 'Card B' });
  await q(`UPDATE cards SET original_builder_agent_id=$2, branch_name='guildwise/card-b' WHERE id=$1`, [
    cardB.id,
    ivan,
  ]);
  await wakeNow(w);
  ceoShift = (await startCeoShift(w, r)).shiftId;
  await q(
    `UPDATE workstation_capabilities SET capabilities = array_append(capabilities, $2)
      WHERE workstation_id=$1 AND NOT ($2 = ANY(capabilities))`,
    [w.workstationId, CONSULT_CHAIN_CAPABILITY],
  );
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q(`UPDATE workstations SET connected=true, last_seen_at=$2 WHERE id=$1`, [
    w.workstationId,
    w.t.clock.now(),
  ]);
});

const tx = <T>(fn: (tx: any) => Promise<T>) => withAppendTx(w.t.app.ctx.pool, fn);
const ctx = () => w.t.app.ctx;

/** The next participant takes its turn: a read-only consult shift is dispatched to it and it reports. */
async function turn(
  consultationId: string,
  op: 'answer' | 'decision' | 'no_answer' | 'agree',
  text: string,
): Promise<{ status: string; outcome?: string; reason?: string; agentId: string }> {
  const c = (await q('SELECT rounds_used FROM consultations WHERE id=$1', [consultationId]))[0]!;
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
  return { ...out, agentId };
}

/** A card question of card A asked by Ann, routed to `agentId` as the colleague step. */
async function question(agentId: string, data?: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  await tx((t) =>
    ctx().store.append(
      [
        {
          streamId: streamId.desk(id),
          event: {
            type: 'QuestionRaised',
            payload: {
              deskItemId: id,
              cardId: cardA.id,
              projectId: w.projectId,
              askedBy: { kind: 'agent', agentId: ann, role: 'builder' },
              question: `Does the cache key include the tenant ${id.slice(0, 8)}?`,
              options: [
                { id: 'o1', label: 'yes' },
                { id: 'o2', label: 'no' },
              ],
              recommendation: 'o1',
              blocking: false,
              routedTo: 'agent',
              routedAgentId: agentId,
              chainLevel: 'peer',
              ...(data ? { data } : {}),
            },
          } as never,
          actor: SYSTEM_ACTOR,
          scope: projectScope(orgId, w.projectId),
        },
      ],
      { tx: t },
    ),
  );
  return id;
}

describe('Ada brings three agents into one group consultation (AC5)', () => {
  it('opens one group with shared turns and it ends with one outcome within the shared turn cap', async () => {
    const res = await act(r, ceoShift, 'consult', {
      agent: ['Ann', 'Ivan', 'Kim'],
      question: 'Which cache layer should the dispatcher use?',
      card: cardA.ref,
      rounds: 2,
      group: true,
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const id = res.result.result.consultationId as string;
    const c = (await q('SELECT * FROM consultations WHERE id=$1', [id]))[0]!;
    expect(c).toMatchObject({ kind: 'group', asker_kind: 'ceo', asker_agent_id: adaId, max_rounds: 2 });
    const members = await q(
      'SELECT agent_id FROM consultation_answerers WHERE consultation_id=$1 ORDER BY position',
      [id],
    );
    // Ada moderates: she is not one of the turn-takers
    expect(members.map((m) => m.agent_id)).toEqual([ann, ivan, kim]);

    const t1 = await turn(id, 'answer', 'Use the in-memory LRU.');
    expect(t1).toMatchObject({ status: 'open', agentId: ann });
    const t2 = await turn(id, 'agree', 'Agreed.');
    expect(t2).toMatchObject({ status: 'open', agentId: ivan });
    const t3 = await turn(id, 'agree', 'Fine by me.');
    expect(t3).toMatchObject({ status: 'ended', outcome: 'answer', reason: 'answered', agentId: kim });

    const end = (await q('SELECT * FROM consultations WHERE id=$1', [id]))[0]!;
    expect(end).toMatchObject({ status: 'ended', outcome: 'answer' });
    expect(Number(end.rounds_used)).toBeLessThanOrEqual(groupTurnCap(2, 3));
    const ended = await q(`SELECT 1 FROM events WHERE stream_id=$1 AND type='ConsultationEnded'`, [
      `consultation-${id}`,
    ]);
    expect(ended).toHaveLength(1);
  });

  it('a group that never agrees stops at the shared turn cap (rounds × participants) with no answer', async () => {
    const res = await act(r, ceoShift, 'consult', {
      agent: 'Ann,Ivan,Kim',
      question: 'Who owns the retry policy?',
      card: cardA.ref,
      rounds: 1,
      group: true,
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const id = res.result.result.consultationId as string;
    expect(await turn(id, 'answer', 'The dispatcher.')).toMatchObject({ status: 'open' });
    expect(await turn(id, 'answer', 'The runner.')).toMatchObject({ status: 'open' });
    const last = await turn(id, 'decision', 'The server.');
    expect(last).toMatchObject({ status: 'ended', outcome: 'no_answer', reason: 'round_limit' });
    const c = (await q('SELECT rounds_used, end_detail FROM consultations WHERE id=$1', [id]))[0]!;
    expect(Number(c.rounds_used)).toBe(groupTurnCap(1, 3));
    expect(c.end_detail).toContain('last proposal');
  });

  it('refuses a group of one, and Ada closes a group she opened with her own outcome', async () => {
    const one = await act(r, ceoShift, 'consult', { agent: 'Kim', question: 'Alone?', group: true });
    expect(JSON.stringify(one)).toMatch(/at least two agents/);
    const res = await act(r, ceoShift, 'consult', {
      agent: ['Ivan', 'Kim'],
      question: 'Should the cache be per tenant?',
      card: cardA.ref,
      group: true,
    });
    const id = res.result.result.consultationId as string;
    await turn(id, 'answer', 'Per tenant.');
    const closed = await act(r, ceoShift, 'consult-close', {
      id,
      outcome: 'decision',
      text: 'Per tenant, as Ivan proposed.',
    });
    expect(closed.ok, JSON.stringify(closed)).toBe(true);
    const c = (await q('SELECT status, outcome, end_detail FROM consultations WHERE id=$1', [id]))[0]!;
    expect(c).toMatchObject({ status: 'ended', outcome: 'decision' });
    expect(c.end_detail).toContain('Per tenant');
    const again = await act(r, ceoShift, 'consult-close', { id, outcome: 'no_answer', text: 'again' });
    expect(JSON.stringify(again)).toMatch(/already ended/);
  });
});

describe('the escalation chain with Ada present', () => {
  it('a colleague who cannot answer sends the question to Ada, and only Ada passes it on to the owner', async () => {
    const item = await question(ivan);
    const id = await tx((t) =>
      startColleagueStep(ctx(), t, {
        orgId,
        projectId: w.projectId,
        cardId: cardA.id,
        deskItemId: item,
        askerAgentId: ann,
        colleagueAgentId: ivan,
        question: 'Does the cache key include the tenant?',
      }),
    );
    expect(id).toBeTruthy();
    await turn(id as string, 'no_answer', 'I did not touch the cache.');
    const esc = await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='ConsultationEscalated'`, [
      `consultation-${id}`,
    ]);
    expect(esc.map((e) => e.payload.toStep)).toEqual(['ada']);
    let d = (await q('SELECT * FROM desk_items WHERE id=$1', [item]))[0]!;
    expect(d).toMatchObject({ status: 'open', routed_to: 'agent', routed_agent_id: adaId });
    expect(isOwnerOnlyItem(d)).toBe(false);

    // Ada cannot answer it either: only then does it reach the owner
    const ada = (await q('SELECT * FROM agents WHERE id=$1', [adaId]))[0]!;
    await tx(async (t) => {
      const { events, route } = await escalateEvents(ctx(), t, d, ada, 'the owner decides the cache policy');
      expect(route.level).toBe('desk');
      await ctx().store.append(events, { tx: t });
    });
    d = (await q('SELECT * FROM desk_items WHERE id=$1', [item]))[0]!;
    expect(d.routed_to).toBe('manager');
  });
});

describe('a card question is routed by the one router (nextRoute raise step)', () => {
  it('a question on card B from another agent goes to the agent who built card B, with the reason', async () => {
    const route = await nextRoute(ctx(), ctx().pool, {
      orgId,
      projectId: w.projectId,
      cardId: cardB.id,
      askerAgentId: kim,
      askerRole: 'architect',
      from: 'raise',
      tried: [],
    });
    expect(route).toMatchObject({ routedTo: 'agent', routedAgentId: ivan, level: 'peer' });
    expect(route.reason).toMatchObject({ code: 'subject_builder' });
  });

  it('with nobody on the card and no senior of the role, the question goes to Ada (no junior picked)', async () => {
    const route = await nextRoute(ctx(), ctx().pool, {
      orgId,
      projectId: w.projectId,
      cardId: cardA.id,
      askerAgentId: ann,
      askerRole: 'builder',
      from: 'raise',
      tried: [],
    });
    expect(route).toMatchObject({ level: 'ceo', routedAgentId: adaId });
  });

  it('an owner-only item is never routed to an agent', async () => {
    const route = await nextRoute(ctx(), ctx().pool, {
      orgId,
      projectId: w.projectId,
      cardId: cardB.id,
      askerAgentId: kim,
      askerRole: 'architect',
      from: 'raise',
      tried: [],
      ownerOnly: true,
    });
    expect(route).toEqual({ routedTo: 'manager', level: 'desk' });
  });
});

describe('owner-only decisions are never settled by agents (AC6)', () => {
  it('`aom answer` on an owner-only item is refused for every agent, Ada included', async () => {
    for (const agentId of [ivan, kim, adaId]) {
      const item = await question(agentId, { ownerOnly: { category: 'spending' } });
      const shift = { id: randomUUID(), agent_id: agentId, desk_item_id: item, org_id: orgId };
      const res = await tx((t) =>
        applyQuestionReport(
          ctx(),
          t,
          {} as never,
          { kind: 'answer', itemId: item, text: 'Yes, raise the budget.' },
          shift,
        ),
      );
      expect(res.accepted).toBe(false);
      expect(res.error).toMatch(/only the owner decides this/);
      expect((await q('SELECT status FROM desk_items WHERE id=$1', [item]))[0]!.status).toBe('open');
    }
  });

  it('existing question flows are unchanged: ordinary and escalated items are not owner-only (regression)', async () => {
    const item = await question(ivan);
    const d = (await q('SELECT * FROM desk_items WHERE id=$1', [item]))[0]!;
    expect(isOwnerOnlyItem(d)).toBe(false);
    const ivanRow = (await q('SELECT * FROM agents WHERE id=$1', [ivan]))[0]!;
    await tx(async (t) => {
      const { events } = await escalateEvents(ctx(), t, d, ivanRow, 'not mine');
      await ctx().store.append(events, { tx: t });
    });
    const after = (await q('SELECT * FROM desk_items WHERE id=$1', [item]))[0]!;
    expect(after.status).toBe('open');
    expect(isOwnerOnlyItem(after)).toBe(false);
    // the topic list only grew: every topic of before is still there, and `owner` is new
    for (const t of ['code', 'design', 'tests', 'requirements', 'dependency', 'order'])
      expect(QUESTION_TOPICS as readonly string[]).toContain(t);
    expect(QUESTION_TOPICS as readonly string[]).toContain('owner');
  });
});
