import { randomUUID } from 'node:crypto';
import { CONSULT_CHAIN_CAPABILITY, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import {
  endConsultation,
  markConsultationDispatched,
  openConsultation,
  recordAnswererReport,
} from '../src/commands/consultations.ts';
import { isOwnerOnlyItem } from '../src/commands/escalation.ts';
import { startColleagueStep } from '../src/consultations/chain.ts';
import { routeConsultation } from '../src/consultations/routing.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { raiseOwnerOnlyQuestion } from '../src/runner-gateway/consult-rpc.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, markOnline, type World } from './helpers/world.ts';

/** Routing to who knows most, the colleague → Ada → owner chain, owner-only asks and the agreed file order. Needs the test database. */
let w: World;
let orgId: string;
let builderA: string;
let builderB: string;
let architect: string;
let cardA: any;
let cardB: any;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
  builderA = (await w.hire('Ann', 'builder', 'junior')).id;
  builderB = (await w.hire('Ivan', 'builder', 'junior')).id;
  architect = (await w.hire('Kim', 'architect', 'senior')).id;
  cardA = await w.card({ title: 'Card A' });
  cardB = await w.card({ title: 'Card B' });
  await q(`UPDATE cards SET original_builder_agent_id=$2, branch_name='guildwise/card-b' WHERE id=$1`, [
    cardB.id,
    builderB,
  ]);
  await markOnline(w.t, w.workstationId);
  await q(
    `INSERT INTO workstation_capabilities (workstation_id, capabilities, updated_at) VALUES ($1,$2,now())
     ON CONFLICT (workstation_id) DO UPDATE SET capabilities = EXCLUDED.capabilities`,
    [w.workstationId, [CONSULT_CHAIN_CAPABILITY]],
  );
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const tx = <T>(fn: (tx: any) => Promise<T>) => withAppendTx(w.t.app.ctx.pool, fn);
const ctx = () => w.t.app.ctx;

/** A blocking card question of card A, routed to `agentId` as the colleague step. */
async function question(agentId: string): Promise<string> {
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
              askedBy: { kind: 'agent', agentId: builderA, role: 'builder' },
              question: 'Does the cache key include the tenant?',
              options: [
                { id: 'o1', label: 'yes' },
                { id: 'o2', label: 'no' },
              ],
              recommendation: 'o1',
              blocking: false,
              routedTo: 'agent',
              routedAgentId: agentId,
              chainLevel: 'peer',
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

describe('routing to the colleague who knows most', () => {
  it('a question about card B’s branch goes to the agent who built card B, with the reason', async () => {
    const r = await routeConsultation(ctx(), ctx().pool, {
      orgId,
      askerAgentId: builderA,
      askerRole: 'builder',
      askerCardId: cardA.id,
      subject: { branch: 'guildwise/card-b' },
      exclude: [],
    });
    expect(r?.agentId).toBe(builderB);
    expect(r?.reason.code).toBe('subject_builder');
    expect(r?.reason.text).toContain('Ivan built');
    expect(r?.reason.text).toContain('guildwise/card-b');
  });

  it('with no known author or reviewer it goes to a senior of the fitting role', async () => {
    const r = await routeConsultation(ctx(), ctx().pool, {
      orgId,
      askerAgentId: builderA,
      askerRole: 'builder',
      askerCardId: null,
      subject: { cardId: cardA.id },
      topic: 'design',
      exclude: [],
    });
    expect(r?.agentId).toBe(architect);
    expect(r?.reason.code).toBe('senior_of_role');
  });
});

describe('the colleague step of a card question', () => {
  it('opens a linked consultation that stores the routing reason, and a colleague answer answers the item', async () => {
    const item = await question(builderB);
    const id = await tx((t) =>
      startColleagueStep(ctx(), t, {
        orgId,
        projectId: w.projectId,
        cardId: cardA.id,
        deskItemId: item,
        askerAgentId: builderA,
        colleagueAgentId: builderB,
        question: 'Does the cache key include the tenant?',
        options: ['yes', 'no'],
        routing: { code: 'subject_builder', text: 'Ivan built card B' },
      }),
    );
    expect(id).toBeTruthy();
    const c = (await q('SELECT * FROM consultations WHERE id=$1', [id]))[0]!;
    expect(c).toMatchObject({ kind: 'question', desk_item_id: item, asker_card_id: cardA.id });
    const a = await q('SELECT routing FROM consultation_answerers WHERE consultation_id=$1', [id]);
    expect(a[0]!.routing).toMatchObject({ code: 'subject_builder' });
    const shiftId = randomUUID();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
       VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
      [shiftId, orgId, builderB, w.workstationId, id],
    );
    await tx((t) => markConsultationDispatched(ctx(), t, id as string, shiftId, builderB));
    const out = await tx((t) =>
      recordAnswererReport(ctx(), t, {
        consultationId: id as string,
        shiftId,
        agentId: builderB,
        op: 'answer',
        parts: [{ kind: 'text', text: 'Yes, see cache.ts.' }],
      }),
    );
    expect(out).toMatchObject({ status: 'ended', outcome: 'answer' });
    const d = (await q('SELECT status FROM desk_items WHERE id=$1', [item]))[0]!;
    const types = (await q('SELECT type FROM events WHERE stream_id=$1', [`desk-${item}`])).map(
      (e) => e.type,
    );
    // answered by the colleague: it never reaches Ada or the owner
    expect(types).toContain('QuestionAnswered');
    expect(types).not.toContain('QuestionEscalated');
    expect(d.status).not.toBe('open');
  });

  it('a colleague who cannot answer sends the question on (Ada, else the owner) and records the escalation', async () => {
    const item = await question(builderB);
    const id = await tx((t) =>
      startColleagueStep(ctx(), t, {
        orgId,
        projectId: w.projectId,
        cardId: cardA.id,
        deskItemId: item,
        askerAgentId: builderA,
        colleagueAgentId: builderB,
        question: 'Does the cache key include the tenant?',
      }),
    );
    expect(id).toBeTruthy();
    await tx((t) => endConsultation(ctx(), t, id as string, 'no_answer', 'no_answer', 'not in the code'));
    const types = (await q('SELECT type FROM events WHERE stream_id=$1', [`desk-${item}`])).map(
      (e) => e.type,
    );
    expect(types).toContain('QuestionEscalated');
    expect(types).not.toContain('QuestionAnswered');
    const esc = await q(
      `SELECT type, payload FROM events WHERE stream_id=$1 AND type='ConsultationEscalated'`,
      [`consultation-${id}`],
    );
    expect(esc).toHaveLength(1);
    // no Ada in this organization: the owner's Desk
    expect(esc[0]!.payload.toStep).toBe('owner');
    expect((await q('SELECT routed_to FROM desk_items WHERE id=$1', [item]))[0]!.routed_to).toBe('manager');
  });

  it('an agent without the chain capability keeps today’s question shift (no consultation)', async () => {
    await q(`UPDATE workstation_capabilities SET capabilities='{}' WHERE workstation_id=$1`, [
      w.workstationId,
    ]);
    try {
      const item = await question(builderB);
      const id = await tx((t) =>
        startColleagueStep(ctx(), t, {
          orgId,
          projectId: w.projectId,
          cardId: cardA.id,
          deskItemId: item,
          askerAgentId: builderA,
          colleagueAgentId: builderB,
          question: 'q',
        }),
      );
      expect(id).toBeNull();
      expect(await q('SELECT id FROM consultations WHERE desk_item_id=$1', [item])).toHaveLength(0);
    } finally {
      await q(`UPDATE workstation_capabilities SET capabilities=$2 WHERE workstation_id=$1`, [
        w.workstationId,
        [CONSULT_CHAIN_CAPABILITY],
      ]);
    }
  });
});

describe('owner-only decisions', () => {
  it('an owner-only ask goes to the owner’s Desk, marked owner-only, and no agent may answer it', async () => {
    const shift = { id: null, org_id: orgId, agent_id: builderA, card_id: cardA.id, project_id: w.projectId };
    const item = await tx((t) =>
      raiseOwnerOnlyQuestion(ctx(), t, shift as never, 'May we raise the monthly budget?', 'spending'),
    );
    const d = (await q('SELECT * FROM desk_items WHERE id=$1', [item]))[0]!;
    expect(d.routed_to).toBe('manager');
    expect(d.data.ownerOnly).toEqual({ category: 'spending' });
    expect(isOwnerOnlyItem(d)).toBe(true);
    expect(await q('SELECT id FROM consultations WHERE desk_item_id=$1', [item])).toHaveLength(0);
  });

  it('an ordinary question item is not owner-only (regression)', () => {
    expect(isOwnerOnlyItem({ kind: 'question', subkind: null, data: {} })).toBe(false);
  });
});

describe('two cards that change the same file', () => {
  it('an agreed order becomes a dependency of the second card on the first, with no owner question', async () => {
    const desksBefore = (await q(`SELECT count(*)::int AS n FROM desk_items WHERE routed_to='manager'`))[0]!
      .n;
    const refs = await q('SELECT id, ref FROM cards WHERE id = ANY($1::uuid[])', [[cardA.id, cardB.id]]);
    const refOf = (id: string) => refs.find((r) => r.id === id)!.ref as string;
    const r: any = await tx((t) =>
      openConsultation(ctx(), t, {
        orgId,
        askerKind: 'agent',
        askerAgentId: builderA,
        answererAgentIds: [builderB],
        question: [{ kind: 'text', text: 'We both change src/cache.ts; who goes first?' }],
        projectId: w.projectId,
        cardId: cardB.id,
        askerCardId: cardA.id,
        file: 'src/cache.ts',
        kind: 'order',
        askerTakesTurns: true,
        proposal: {
          kind: 'decision',
          text: 'B first',
          order: { first: refOf(cardB.id), after: refOf(cardA.id) },
          by: builderA,
          turn: 0,
        },
      }),
    );
    await tx((t) => endConsultation(ctx(), t, r.consultationId, 'decision', 'answered'));
    const deps = await q('SELECT depends_on_card_id FROM card_dependencies WHERE card_id=$1', [cardA.id]);
    expect(deps.map((d) => d.depends_on_card_id)).toContain(cardB.id);
    const applied = await q(
      `SELECT payload FROM events WHERE stream_id=$1 AND type='ConsultationOrderApplied'`,
      [`consultation-${r.consultationId}`],
    );
    expect(applied[0]!.payload).toMatchObject({ applied: true, firstCardId: cardB.id, thenCardId: cardA.id });
    const desksAfter = (await q(`SELECT count(*)::int AS n FROM desk_items WHERE routed_to='manager'`))[0]!.n;
    expect(desksAfter).toBe(desksBefore);
  });
});
