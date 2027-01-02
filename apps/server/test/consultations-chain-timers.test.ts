import { randomUUID } from 'node:crypto';
import { CONSULT_CHAIN, CONSULT_CHAIN_CAPABILITY, streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { questionClockStep } from '../src/ceo/question-clock.ts';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import {
  markConsultationDispatched,
  openConsultation,
  recordAnswererReport,
} from '../src/commands/consultations.ts';
import { escalateEvents } from '../src/commands/escalation.ts';
import { consultChainPass, startColleagueStep } from '../src/consultations/chain.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * The time limit of each chain step (a colleague who never starts goes on to Ada, then the owner), an agent's advice
 * nobody could give going to Ada as a non-blocking question, and the owner's note of 24 Dec on the question clock (a
 * question Ada missed goes to a colleague first; after the colleague, straight to the owner). Needs the test database.
 */
let w: World;
let r: FakeRunner;
let orgId: string;
let adaId: string;
let ann: string;
let ivan: string;
let cardA: any;
let cardB: any;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
  r = await w.connectRunner({ capabilities: ['ceo:1', CONSULT_CHAIN_CAPABILITY] });
  adaId = await appoint(w);
  ann = (await w.hire('Ann', 'builder', 'junior')).id;
  ivan = (await w.hire('Ivan', 'builder', 'junior')).id;
  cardA = await w.card({ title: 'Card A' });
  cardB = await w.card({ title: 'Card B' });
  await q(`UPDATE cards SET original_builder_agent_id=$2 WHERE id=$1`, [cardB.id, ivan]);
  await wakeNow(w);
  await startCeoShift(w, r);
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
const online = () =>
  q(`UPDATE workstations SET connected=true, last_seen_at=$2 WHERE id=$1`, [
    w.workstationId,
    w.t.clock.now(),
  ]);
beforeEach(online);

const tx = <T>(fn: (tx: any) => Promise<T>) => withAppendTx(w.t.app.ctx.pool, fn);
const ctx = () => w.t.app.ctx;
const minutes = async (m: number) => {
  w.t.clock.advance(m * 60_000);
  await online();
};

/** A card question of `cardId` asked by Ann, routed to `agentId` as the colleague step. */
async function question(agentId: string, cardId: string, data?: Record<string, unknown>): Promise<string> {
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
              cardId,
              projectId: w.projectId,
              askedBy: { kind: 'agent', agentId: ann, role: 'builder' },
              question: `Which index does the lookup ${id.slice(0, 8)} use?`,
              options: [
                { id: 'o1', label: 'the btree' },
                { id: 'o2', label: 'the hash' },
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

const item = async (id: string) => (await q('SELECT * FROM desk_items WHERE id=$1', [id]))[0]!;

describe('each chain step has a time limit (consultChainPass)', () => {
  it('a colleague who never starts: after the start limit the question goes to Ada, and only Ada sends it to the owner', async () => {
    const id = await question(ivan, cardA.id);
    const c = await tx((t) =>
      startColleagueStep(ctx(), t, {
        orgId,
        projectId: w.projectId,
        cardId: cardA.id,
        deskItemId: id,
        askerAgentId: ann,
        colleagueAgentId: ivan,
        question: 'Which index does the lookup use?',
      }),
    );
    expect(c).toBeTruthy();

    // before the limit nothing happens
    await minutes(CONSULT_CHAIN.colleagueStartMinutes - 1);
    expect(await consultChainPass(ctx())).toEqual([]);
    expect((await q('SELECT status FROM consultations WHERE id=$1', [c]))[0]!.status).toBe('open');

    await minutes(2);
    expect(await consultChainPass(ctx())).toEqual([c]);
    const ended = (await q('SELECT * FROM consultations WHERE id=$1', [c]))[0]!;
    expect(ended).toMatchObject({ status: 'ended', outcome: 'no_answer' });
    expect(ended.end_detail).toMatch(/not started within 10 minutes/);
    let d = await item(id);
    expect(d).toMatchObject({ status: 'open', routed_to: 'agent', routed_agent_id: adaId });
    const esc = await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='ConsultationEscalated'`, [
      `consultation-${c}`,
    ]);
    expect(esc.map((e) => e.payload.toStep)).toEqual(['ada']);

    // Ada passes it on: then it reaches the owner
    const ada = (await q('SELECT * FROM agents WHERE id=$1', [adaId]))[0]!;
    await tx(async (t) => {
      const { events, route } = await escalateEvents(ctx(), t, d, ada, 'only the owner knows');
      expect(route.level).toBe('desk');
      await ctx().store.append(events, { tx: t });
    });
    d = await item(id);
    expect(d.routed_to).toBe('manager');
  });

  it('a colleague step that was dispatched is left to its own deadline', async () => {
    const id = await question(ivan, cardA.id);
    const c = (await tx((t) =>
      startColleagueStep(ctx(), t, {
        orgId,
        projectId: w.projectId,
        cardId: cardA.id,
        deskItemId: id,
        askerAgentId: ann,
        colleagueAgentId: ivan,
        question: 'Which index?',
      }),
    )) as string;
    const shiftId = randomUUID();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
       VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
      [shiftId, orgId, ivan, w.workstationId, c],
    );
    await tx((t) => markConsultationDispatched(ctx(), t, c, shiftId, ivan));
    await minutes(CONSULT_CHAIN.colleagueStartMinutes + 1);
    expect(await consultChainPass(ctx())).toEqual([]);
    expect((await q('SELECT status FROM consultations WHERE id=$1', [c]))[0]!.status).not.toBe('ended');
    await tx((t) =>
      recordAnswererReport(ctx(), t, {
        consultationId: c,
        shiftId,
        agentId: ivan,
        op: 'answer',
        parts: [{ kind: 'text', text: 'The btree.' }],
      }),
    );
    expect((await item(id)).status).toBe('answered');
  });
});

describe("an agent's advice nobody could give goes to Ada (4.4 B.2)", () => {
  it('raises one non-blocking question for Ada, linked to the consultation; the owner gets nothing', async () => {
    const opened = (await tx((t) =>
      openConsultation(ctx(), t, {
        orgId,
        projectId: w.projectId,
        cardId: cardB.id,
        askerKind: 'agent',
        askerAgentId: ann,
        answererAgentIds: [ivan],
        question: [{ kind: 'text', text: 'Is the btree index still used by the importer?' }],
        rounds: 1,
      }),
    )) as { consultationId: string };
    const c = opened.consultationId;
    const managerBefore = (
      await q(`SELECT count(*)::int AS n FROM desk_items WHERE org_id=$1 AND routed_to='manager'`, [orgId])
    )[0]!.n;
    const shiftId = randomUUID();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
       VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
      [shiftId, orgId, ivan, w.workstationId, c],
    );
    await tx((t) => markConsultationDispatched(ctx(), t, c, shiftId, ivan));
    await tx((t) =>
      recordAnswererReport(ctx(), t, {
        consultationId: c,
        shiftId,
        agentId: ivan,
        op: 'no_answer',
        parts: [{ kind: 'text', text: 'I do not know the importer.' }],
      }),
    );
    const asks = await q(`SELECT * FROM desk_items WHERE data->>'consultationId'=$1`, [c]);
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ routed_to: 'agent', routed_agent_id: adaId, blocking: false });
    expect(asks[0]!.title).toMatch(/btree index/);
    const esc = await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='ConsultationEscalated'`, [
      `consultation-${c}`,
    ]);
    expect(esc.map((e) => e.payload.toStep)).toEqual(['ada']);
    const managerAfter = (
      await q(`SELECT count(*)::int AS n FROM desk_items WHERE org_id=$1 AND routed_to='manager'`, [orgId])
    )[0]!.n;
    expect(managerAfter).toBe(managerBefore);
  });

  it('an answered consultation or one the asker ended raises nothing for Ada', async () => {
    const opened = (await tx((t) =>
      openConsultation(ctx(), t, {
        orgId,
        projectId: w.projectId,
        askerKind: 'agent',
        askerAgentId: ann,
        answererAgentIds: [ivan],
        question: [{ kind: 'text', text: 'Do we still need the legacy flag?' }],
        rounds: 1,
      }),
    )) as { consultationId: string };
    const c = opened.consultationId;
    const shiftId = randomUUID();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
       VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
      [shiftId, orgId, ivan, w.workstationId, c],
    );
    await tx((t) => markConsultationDispatched(ctx(), t, c, shiftId, ivan));
    await tx((t) =>
      recordAnswererReport(ctx(), t, {
        consultationId: c,
        shiftId,
        agentId: ivan,
        op: 'answer',
        parts: [{ kind: 'text', text: 'No.' }],
      }),
    );
    expect(await q(`SELECT 1 FROM desk_items WHERE data->>'consultationId'=$1`, [c])).toHaveLength(0);
  });
});

describe('the question clock: a question Ada missed goes to a colleague before the owner (4.10)', () => {
  /** A blocking question of Ann on `cardId`, held for Ada, asked now. */
  const held = async (cardId: string, title: string, data: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const now = w.t.clock.now();
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, card_id, kind, status, routed_to, title, body, blocking,
         affected_card_ids, asked_by_kind, asked_by_agent_id, asked_by_role, triage, held_for, data, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'question','open','manager',$5,$5,true,ARRAY[$4]::uuid[],'agent',$6,'builder','pending',
               'involvement',$7,$8,$8)`,
      [id, orgId, w.projectId, cardId, title, ann, JSON.stringify(data), now],
    );
    await q(`INSERT INTO card_blockers (card_id, desk_item_id) VALUES ($1,$2)`, [cardId, id]);
    return id;
  };
  const clockTo12 = async () => {
    for (let m = 1; m <= 12; m++) {
      await minutes(1);
      await questionClockStep(ctx(), w.t.clock.now());
    }
  };

  it('Ada offline at T0+12 and a colleague free: the colleague gets it, no owner item; when the colleague fails it goes straight to the owner naming who and when', async () => {
    const id = await held(cardB.id, 'Should the importer keep the btree index on card B?');
    await clockTo12();
    let d = await item(id);
    expect(d).toMatchObject({
      status: 'open',
      triage: 'released',
      routed_to: 'agent',
      routed_agent_id: ivan,
    });
    expect(d.data.adaMissed).toMatchObject({ colleagueAgentId: ivan, colleagueName: 'Ivan' });
    const c = (await q(`SELECT * FROM consultations WHERE desk_item_id=$1`, [id]))[0];
    expect(c).toMatchObject({ kind: 'question', status: 'open' });

    // the colleague never starts: not back to Ada, straight to the owner, naming Ivan and the time
    await minutes(CONSULT_CHAIN.colleagueStartMinutes + 1);
    await consultChainPass(ctx());
    d = await item(id);
    expect(d.routed_to).toBe('manager');
    const esc = await q(
      `SELECT payload FROM events WHERE stream_id=$1 AND type='QuestionEscalated' ORDER BY seq DESC LIMIT 1`,
      [streamId.desk(id)],
    );
    expect(esc[0]!.payload.note).toMatch(
      /Ada Prime could not take it at \d\d:\d\d; Ivan was asked at \d\d:\d\d and did not answer by \d\d:\d\d/,
    );
    expect(esc[0]!.payload.routedAgentId).toBeUndefined();
  });

  it('an owner-only question Ada missed goes to the Desk at once, never to a colleague', async () => {
    const id = await held(cardB.id, 'May we raise the monthly budget?', {
      ownerOnly: { category: 'spending' },
    });
    await clockTo12();
    const d = await item(id);
    expect(d).toMatchObject({ triage: 'released', routed_to: 'manager' });
    expect(d.data.adaMissed).toBeUndefined();
    expect(await q(`SELECT 1 FROM consultations WHERE desk_item_id=$1`, [id])).toHaveLength(0);
  });

  it('nobody can take it: released to the Desk with the reason', async () => {
    await q(`UPDATE agents SET status='needs_rehome' WHERE id=$1`, [ivan]);
    try {
      const id = await held(cardB.id, 'Does card B need the new column?');
      await clockTo12();
      const d = await item(id);
      expect(d).toMatchObject({ triage: 'released', routed_to: 'manager' });
      const rel = await q(
        `SELECT payload FROM events WHERE stream_id=$1 AND type='DeskItemTriaged' ORDER BY seq DESC LIMIT 1`,
        [streamId.desk(id)],
      );
      expect(rel[0]!.payload.note).toMatch(/no colleague could take it/);
    } finally {
      await q(`UPDATE agents SET status='active' WHERE id=$1`, [ivan]);
    }
  });
});
