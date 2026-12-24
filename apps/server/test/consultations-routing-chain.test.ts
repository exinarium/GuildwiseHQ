import { randomUUID } from 'node:crypto';
import { CONSULT_CHAIN_CAPABILITY, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projectScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import {
  applyConsultReport,
  endConsultation,
  markConsultationDispatched,
  openConsultation,
  recordAnswererReport,
} from '../src/commands/consultations.ts';
import { isOwnerOnlyItem } from '../src/commands/escalation.ts';
import { startColleagueStep } from '../src/consultations/chain.ts';
import { routeConsultation, subjectHolderRoutes } from '../src/consultations/routing.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { consultAskRpc, raiseOwnerOnlyQuestion } from '../src/runner-gateway/consult-rpc.ts';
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

/** A running card shift of `agentId` on `cardId` (the asker of `aom consult ask`). */
async function cardShift(agentId: string, cardId: string): Promise<any> {
  const id = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, started_at)
     VALUES ($1,$2,$3,$4,$5,'card','build','running','mock','mock',now())`,
    [id, orgId, agentId, w.workstationId, cardId],
  );
  return (await q('SELECT * FROM shifts WHERE id=$1', [id]))[0]!;
}

/** Dispatches the next turn of `consultationId` to `agentId` and returns its consult shift row. */
async function consultTurn(consultationId: string, agentId: string): Promise<any> {
  const id = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
     VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
    [id, orgId, agentId, w.workstationId, consultationId],
  );
  await tx((t) => markConsultationDispatched(ctx(), t, consultationId, id, agentId));
  return (await q('SELECT * FROM shifts WHERE id=$1', [id]))[0]!;
}

const ownerItems = async () =>
  (await q(`SELECT count(*)::int AS n FROM desk_items WHERE routed_to='manager'`))[0]!.n as number;
const refOfCard = async (id: string) =>
  (await q('SELECT ref FROM cards WHERE id=$1', [id]))[0]!.ref as string;
const dependsOn = async (cardId: string) =>
  (await q('SELECT depends_on_card_id FROM card_dependencies WHERE card_id=$1', [cardId])).map(
    (d) => d.depends_on_card_id as string,
  );
const orderApplied = (consultationId: string) =>
  q(`SELECT payload FROM events WHERE stream_id=$1 AND type='ConsultationOrderApplied'`, [
    `consultation-${consultationId}`,
  ]);

describe('a file order agreed through aom consult (the real path)', () => {
  /** Two fresh cards: X (asked from, built by Ann) and Y (built by Ivan, the routed colleague). */
  async function twoCards() {
    const x = await w.card({ title: 'Card X' });
    const y = await w.card({ title: 'Card Y' });
    await q(`UPDATE cards SET original_builder_agent_id=$2 WHERE id=$1`, [x.id, builderA]);
    await q(`UPDATE cards SET original_builder_agent_id=$2 WHERE id=$1`, [y.id, builderB]);
    return { x, y, xRef: await refOfCard(x.id), yRef: await refOfCard(y.id) };
  }

  it('the asker proposes, the colleague agrees: the dependency, ConsultationOrderApplied and no owner item', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    const before = await ownerItems();
    const asker = await cardShift(builderA, x.id);
    const [ok, res, err] = await consultAskRpc(ctx(), asker, {
      question: 'We both change src/cache.ts; who goes first?',
      aboutCard: yRef,
      aboutFile: 'src/cache.ts',
      proposeOrder: { first: yRef, after: xRef },
    });
    expect(err).toBeUndefined();
    expect(ok).toBe(true);
    const id = (res as { consultationId: string }).consultationId;
    const c = (await q('SELECT * FROM consultations WHERE id=$1', [id]))[0]!;
    expect(c).toMatchObject({ kind: 'order', asker_card_id: x.id, card_id: y.id });
    // routed to the agent who built card Y, with the reason
    const answerers = await q(
      'SELECT agent_id, routing, stance FROM consultation_answerers WHERE consultation_id=$1 ORDER BY position',
      [id],
    );
    expect(answerers.map((a) => a.agent_id)).toEqual([builderB, builderA]);
    expect(answerers[0]!.routing).toMatchObject({ code: 'subject_builder', subjectCardId: y.id });
    // the opening is the asker's proposal: the asker already agrees
    expect(answerers[1]!.stance).toMatchObject({ agree: true });

    const ivanTurn = await consultTurn(id, builderB);
    const out = await tx((t) =>
      applyConsultReport(ctx(), t, { kind: 'consult', op: 'agree', text: 'Fine, mine first.' }, ivanTurn),
    );
    expect(out).toEqual({ accepted: true });
    expect((await q('SELECT status, outcome FROM consultations WHERE id=$1', [id]))[0]).toMatchObject({
      status: 'ended',
      outcome: 'decision',
    });
    expect(await dependsOn(x.id)).toContain(y.id);
    expect(await dependsOn(y.id)).not.toContain(x.id);
    const applied = await orderApplied(id);
    expect(applied).toHaveLength(1);
    expect(applied[0]!.payload).toMatchObject({ applied: true, firstCardId: y.id, thenCardId: x.id });
    expect(await ownerItems()).toBe(before);
  });

  it('a counter-proposal that the asker agrees to is the order applied', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    const before = await ownerItems();
    const asker = await cardShift(builderA, x.id);
    const [ok, res] = await consultAskRpc(ctx(), asker, {
      question: 'We both change src/db/sql.ts; may mine go first?',
      aboutCard: yRef,
      proposeOrder: { first: xRef, after: yRef },
    });
    expect(ok).toBe(true);
    const id = (res as { consultationId: string }).consultationId;
    // Ivan counters: his card first
    const ivanTurn = await consultTurn(id, builderB);
    expect(
      await tx((t) =>
        applyConsultReport(
          ctx(),
          t,
          {
            kind: 'consult',
            op: 'decision',
            text: 'Mine is nearly done; mine first.',
            order: { first: yRef, after: xRef },
          },
          ivanTurn,
        ),
      ),
    ).toEqual({ accepted: true });
    expect((await q('SELECT status FROM consultations WHERE id=$1', [id]))[0]!.status).not.toBe('ended');
    expect(await dependsOn(x.id)).not.toContain(y.id);
    // the asker takes the last turn and agrees with the counter-proposal
    const annTurn = await consultTurn(id, builderA);
    expect(
      await tx((t) =>
        applyConsultReport(ctx(), t, { kind: 'consult', op: 'agree', text: 'Agreed.' }, annTurn),
      ),
    ).toEqual({ accepted: true });
    expect(await dependsOn(x.id)).toContain(y.id);
    expect(await dependsOn(y.id)).not.toContain(x.id);
    expect((await orderApplied(id))[0]!.payload).toMatchObject({
      applied: true,
      firstCardId: y.id,
      thenCardId: x.id,
    });
    expect(await ownerItems()).toBe(before);
  });

  it('an order that names a card outside the consultation is refused at the ask, at a turn and when applied', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    const foreign = await w.card({ title: 'Somebody else’s card' });
    const foreignRef = await refOfCard(foreign.id);
    const asker = await cardShift(builderA, x.id);

    // at the ask
    const [okAsk, , errAsk] = await consultAskRpc(ctx(), asker, {
      question: 'Who goes first?',
      aboutCard: yRef,
      proposeOrder: { first: xRef, after: foreignRef },
    });
    expect(okAsk).toBe(false);
    expect(errAsk).toContain('may only name the two cards');
    // without the other card named, an order has no second card
    const [okNoOther, , errNoOther] = await consultAskRpc(ctx(), asker, {
      question: 'Who goes first?',
      agent: 'Ivan',
      proposeOrder: { first: xRef, after: yRef },
    });
    expect(okNoOther).toBe(false);
    expect(errNoOther).toContain('--about-card');

    // at a turn
    const [ok, res] = await consultAskRpc(ctx(), asker, {
      question: 'We both change src/a.ts; who goes first?',
      aboutCard: yRef,
      proposeOrder: { first: xRef, after: yRef },
    });
    expect(ok).toBe(true);
    const id = (res as { consultationId: string }).consultationId;
    const ivanTurn = await consultTurn(id, builderB);
    const out = await tx((t) =>
      applyConsultReport(
        ctx(),
        t,
        {
          kind: 'consult',
          op: 'decision',
          text: 'That one first.',
          order: { first: foreignRef, after: xRef },
        },
        ivanTurn,
      ),
    );
    expect(out.accepted).toBe(false);
    expect(out.error).toContain('may only name the two cards');

    // and when applied (a proposal written past the checks is still never applied)
    const r: any = await tx((t) =>
      openConsultation(ctx(), t, {
        orgId,
        askerKind: 'agent',
        askerAgentId: builderA,
        answererAgentIds: [builderB],
        question: [{ kind: 'text', text: 'Who goes first?' }],
        projectId: w.projectId,
        cardId: y.id,
        askerCardId: x.id,
        kind: 'order',
        askerTakesTurns: true,
        proposal: {
          kind: 'decision',
          text: 'X first',
          order: { first: xRef, after: yRef },
          by: builderA,
          turn: 0,
        },
      }),
    );
    await q(`UPDATE consultations SET proposal=$2::jsonb WHERE id=$1`, [
      r.consultationId,
      JSON.stringify({
        kind: 'decision',
        text: 'foreign first',
        order: { first: foreignRef, after: xRef },
        by: builderA,
        turn: 1,
      }),
    ]);
    await tx((t) => endConsultation(ctx(), t, r.consultationId, 'decision', 'answered'));
    expect(await dependsOn(x.id)).not.toContain(foreign.id);
    expect((await orderApplied(r.consultationId))[0]!.payload).toMatchObject({ applied: false });

    // the core refuses a foreign order at the open too
    await expect(
      tx((t) =>
        openConsultation(ctx(), t, {
          orgId,
          askerKind: 'agent',
          askerAgentId: builderA,
          answererAgentIds: [builderB],
          question: [{ kind: 'text', text: 'Who goes first?' }],
          projectId: w.projectId,
          cardId: y.id,
          askerCardId: x.id,
          kind: 'order',
          askerTakesTurns: true,
          proposal: {
            kind: 'decision',
            text: 'F first',
            order: { first: foreignRef, after: yRef },
            by: builderA,
            turn: 0,
          },
        }),
      ),
    ).rejects.toThrow('may only name the two cards');
  });
  const consultationsOf = async (cardId: string) =>
    (await q('SELECT count(*)::int AS n FROM consultations WHERE asker_card_id=$1', [cardId]))[0]!
      .n as number;
  const refusalNotes = async (cardId: string) =>
    q(
      `SELECT payload FROM events WHERE stream_id=$1 AND type='ThreadMessagePosted' AND payload->'data'->'consultRefusal'->>'kind'='order_participant'`,
      [`thread-${cardId}`],
    );

  it('refuses --agent with --propose-order unless the agent worked on the other card; nothing opens or changes', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    const asker = await cardShift(builderA, x.id);
    for (const agent of ['Kim', 'Ann']) {
      const [ok, , err] = await consultAskRpc(ctx(), asker, {
        question: 'Who goes first?',
        aboutCard: yRef,
        agent,
        proposeOrder: { first: yRef, after: xRef },
      });
      expect(ok).toBe(false);
      expect(err).toContain(yRef);
      expect(err).toContain('Ivan');
      expect(err).toContain('--agent');
    }
    expect(await consultationsOf(x.id)).toBe(0);
    expect(await dependsOn(x.id)).toEqual([]);
    expect(await dependsOn(y.id)).toEqual([]);
    expect(await refusalNotes(x.id)).toHaveLength(2);
  });

  it('no flag combination lets an unrelated agent agree an order', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    await q(`UPDATE cards SET branch_name=$2 WHERE id=$1`, [y.id, `guildwise/${yRef.toLowerCase()}-y`]);
    await q(
      `INSERT INTO card_diffs (card_id, sha, body, bytes, paths, created_at) VALUES ($1,'abc','',0,$2::jsonb,now())`,
      [y.id, JSON.stringify(['src/only-y.ts'])],
    );
    const asker = await cardShift(builderA, x.id);
    const combos: Array<Record<string, unknown>> = [
      { aboutCard: yRef },
      { aboutCard: yRef, aboutFile: 'src/only-y.ts' },
      { aboutCard: yRef, topic: 'tests' },
      { aboutCard: yRef, topic: 'code' },
      { aboutFile: 'src/only-y.ts' },
      { aboutBranch: `guildwise/${yRef.toLowerCase()}-y` },
    ];
    for (const c of combos) {
      const [ok, , err] = await consultAskRpc(ctx(), asker, {
        question: 'Who goes first?',
        agent: 'Kim',
        proposeOrder: { first: yRef, after: xRef },
        ...c,
      });
      expect(ok).toBe(false);
      expect(err).toBeTruthy();
    }
    expect(await consultationsOf(x.id)).toBe(0);
    // a closed other card has its own refusal
    await q(`UPDATE cards SET status='done' WHERE id=$1`, [y.id]);
    const [okClosed, , errClosed] = await consultAskRpc(ctx(), asker, {
      question: 'Who goes first?',
      aboutCard: yRef,
      proposeOrder: { first: yRef, after: xRef },
    });
    expect(okClosed).toBe(false);
    expect(errClosed).toContain('closed');
  });

  it('--agent with the agent of the other card opens the order as before', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    const asker = await cardShift(builderA, x.id);
    const [ok, res] = await consultAskRpc(ctx(), asker, {
      question: 'Who goes first?',
      aboutCard: yRef,
      agent: 'Ivan',
      proposeOrder: { first: yRef, after: xRef },
    });
    expect(ok).toBe(true);
    const id = (res as { consultationId: string }).consultationId;
    expect((await q('SELECT kind, card_id FROM consultations WHERE id=$1', [id]))[0]).toMatchObject({
      kind: 'order',
      card_id: y.id,
    });
    const a = await q(
      'SELECT agent_id, routing FROM consultation_answerers WHERE consultation_id=$1 ORDER BY position',
      [id],
    );
    expect(a[0]!.agent_id).toBe(builderB);
    expect(a[0]!.routing).toMatchObject({ code: 'named', subjectCardId: y.id });
  });

  it('without --agent a card nobody worked on is refused (no previous-holder or role fallback)', async () => {
    const { x, xRef } = await twoCards();
    const y2 = await w.card({ title: 'Card Y2' });
    const y2Ref = await refOfCard(y2.id);
    // Kim is a free senior architect (the old role fallback); she never worked on Y2
    const asker = await cardShift(builderA, x.id);
    const [ok, , err] = await consultAskRpc(ctx(), asker, {
      question: 'Who goes first?',
      aboutCard: y2Ref,
      proposeOrder: { first: y2Ref, after: xRef },
    });
    expect(ok).toBe(false);
    expect(err).toContain('Nobody who designed, built or reviewed');
    expect(await consultationsOf(x.id)).toBe(0);
  });

  it('--agent without --propose-order is unchanged', async () => {
    const { x, yRef } = await twoCards();
    const asker = await cardShift(builderA, x.id);
    const [ok, res] = await consultAskRpc(ctx(), asker, {
      question: 'Do you know this code?',
      aboutCard: yRef,
      agent: 'Kim',
    });
    expect(ok).toBe(true);
    const id = (res as { consultationId: string }).consultationId;
    expect((await q('SELECT kind FROM consultations WHERE id=$1', [id]))[0]!.kind).toBe('advice');
    const a = await q('SELECT agent_id, routing FROM consultation_answerers WHERE consultation_id=$1', [id]);
    expect(a[0]!.agent_id).toBe(architect);
    expect(a[0]!.routing).toMatchObject({ code: 'named' });
    expect((a[0]!.routing as any).subjectCardId).toBeUndefined();
  });

  it('subjectHolderRoutes lists each reachable holder once, in role order; routeConsultation keeps the first', async () => {
    const { y } = await twoCards();
    await q(`UPDATE cards SET original_builder_agent_id=$2 WHERE id=$1`, [y.id, builderB]);
    const input = {
      orgId,
      askerAgentId: builderA,
      askerRole: 'builder',
      askerCardId: null,
      subject: { cardId: y.id },
      topic: 'order',
      exclude: [],
    };
    const all = await subjectHolderRoutes(ctx(), ctx().pool, input);
    expect(all.routes.map((r) => r.agentId)).toEqual([builderB]);
    const r = await routeConsultation(ctx(), ctx().pool, input);
    expect(r?.agentId).toBe(builderB);
    expect(r?.reason.code).toBe('subject_builder');
  });
});
