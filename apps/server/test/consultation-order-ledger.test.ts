import { randomUUID } from 'node:crypto';
import { CONSULT_CHAIN_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYSTEM_ACTOR } from '../src/commands/common.ts';
import {
  applyConsultReport,
  endConsultation,
  markConsultationDispatched,
  openConsultation,
} from '../src/commands/consultations.ts';
import { shareConsultationOutcomeIn } from '../src/consultations/share.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { consultAskRpc } from '../src/runner-gateway/consult-rpc.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, markOnline, ok, type World } from './helpers/world.ts';

/**
 * An agreed file order is always written to the ledger with a link back to the consultation, whether or not the order
 * could be applied as a card dependency, and only when the consultation touches one project. Needs the test database.
 */
let w: World;
let orgId: string;
let builderA: string;
let builderB: string;
let projectB: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
  builderA = (await w.hire('Ann', 'builder', 'junior')).id;
  builderB = (await w.hire('Ivan', 'builder', 'junior')).id;
  const b = await ok<any>(
    w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key: 'ORD', name: 'Order two' } }),
    201,
  );
  projectB = b.project.id;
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

const refOfCard = async (id: string) =>
  (await q('SELECT ref FROM cards WHERE id=$1', [id]))[0]!.ref as string;
const ledgerOf = (consultationId: string) =>
  q('SELECT * FROM ledger_entries WHERE source_consultation_id=$1', [consultationId]);
const orderApplied = (consultationId: string) =>
  q(`SELECT payload FROM events WHERE stream_id=$1 AND type='ConsultationOrderApplied'`, [
    `consultation-${consultationId}`,
  ]);

/** Two fresh cards: X (built by Ann, who asks) and Y (built by Ivan, the routed colleague). */
async function twoCards() {
  const x = await w.card({ title: 'Card X' });
  const y = await w.card({ title: 'Card Y' });
  await q(`UPDATE cards SET original_builder_agent_id=$2 WHERE id=$1`, [x.id, builderA]);
  await q(`UPDATE cards SET original_builder_agent_id=$2 WHERE id=$1`, [y.id, builderB]);
  return { x, y, xRef: await refOfCard(x.id), yRef: await refOfCard(y.id) };
}

async function cardShift(agentId: string, cardId: string): Promise<any> {
  const id = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, started_at)
     VALUES ($1,$2,$3,$4,$5,'card','build','running','mock','mock',now())`,
    [id, orgId, agentId, w.workstationId, cardId],
  );
  return (await q('SELECT * FROM shifts WHERE id=$1', [id]))[0]!;
}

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

/** An order consultation between X and Y with Ann's proposal "Y first", opened through the command. */
async function openOrder(x: any, y: any, xRef: string, yRef: string): Promise<string> {
  const r: any = await tx((t) =>
    openConsultation(ctx(), t, {
      orgId,
      askerKind: 'agent',
      askerAgentId: builderA,
      answererAgentIds: [builderB],
      question: [{ kind: 'text', text: 'We both change src/router.ts; who goes first?' }],
      projectId: w.projectId,
      cardId: y.id,
      askerCardId: x.id,
      file: 'src/router.ts',
      kind: 'order',
      askerTakesTurns: true,
      proposal: {
        kind: 'decision',
        text: 'Y first',
        order: { first: yRef, after: xRef },
        by: builderA,
        turn: 0,
      },
    }),
  );
  return r.consultationId as string;
}

describe('an agreed file order in the ledger', () => {
  it('agreed through aom consult: one ledger entry linked to the consultation, saying the order was applied', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    const asker = await cardShift(builderA, x.id);
    const [okAsk, res, err] = await consultAskRpc(ctx(), asker, {
      question: 'We both change src/cache/keys.ts; who goes first?',
      aboutCard: yRef,
      aboutFile: 'src/cache/keys.ts',
      proposeOrder: { first: yRef, after: xRef },
    });
    expect(err).toBeUndefined();
    expect(okAsk).toBe(true);
    const id = (res as { consultationId: string }).consultationId;
    const ivanTurn = await consultTurn(id, builderB);
    expect(
      await tx((t) =>
        applyConsultReport(ctx(), t, { kind: 'consult', op: 'agree', text: 'Fine, mine first.' }, ivanTurn),
      ),
    ).toEqual({ accepted: true });
    expect((await q('SELECT status, outcome FROM consultations WHERE id=$1', [id]))[0]).toMatchObject({
      status: 'ended',
      outcome: 'decision',
    });
    expect((await orderApplied(id))[0]!.payload).toMatchObject({ applied: true });

    const entries = await ledgerOf(id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ source_consultation_id: id, project_id: w.projectId });
    expect(entries[0]!.body).toContain('The order was applied as a card dependency.');
    expect(entries[0]!.body).not.toContain('not applied');
    expect(entries[0]!.tags).toEqual(expect.arrayContaining(['consultation', 'decision']));
    // The link works: the ledger page carries the consultation id and the consultation opens.
    const page = await ok<any>(
      w.t.req('GET', `/api/ledger?projectId=${w.projectId}`, { cookie: w.owner.cookie }),
    );
    expect(page.entries.find((e: any) => e.id === entries[0]!.id).consultationId).toBe(id);
    await ok(w.t.req('GET', `/api/consultations/${id}`, { cookie: w.owner.cookie }));
    // Writing again (the admin share) adds nothing.
    const again = await tx((t) => shareConsultationOutcomeIn(ctx(), t, id, SYSTEM_ACTOR, 'admin'));
    expect(again.entryIds).toEqual([entries[0]!.id]);
    expect(await ledgerOf(id)).toHaveLength(1);
  });

  it('an order that could not be applied is still recorded, with the reason it was not applied', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    // X already waits for Y: the agreed order changes nothing on the cards.
    await q('INSERT INTO card_dependencies (card_id, depends_on_card_id) VALUES ($1,$2)', [x.id, y.id]);
    const id = await openOrder(x, y, xRef, yRef);
    await tx((t) => endConsultation(ctx(), t, id, 'decision', 'answered'));
    expect((await orderApplied(id))[0]!.payload).toMatchObject({ applied: false });

    const entries = await ledgerOf(id);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.source_consultation_id).toBe(id);
    expect(entries[0]!.body).toContain('The order was not applied');
    expect(entries[0]!.body).toContain('already waits for');
  });

  it('an order consultation that touches two projects writes nothing; the end still succeeds', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    const id = await openOrder(x, y, xRef, yRef);
    // The consultation now touches project B (its own) and project A (the cards).
    await q('UPDATE consultations SET project_id=$2 WHERE id=$1', [id, projectB]);
    await tx((t) => endConsultation(ctx(), t, id, 'decision', 'answered'));
    expect((await q('SELECT status, outcome FROM consultations WHERE id=$1', [id]))[0]).toMatchObject({
      status: 'ended',
      outcome: 'decision',
    });
    expect(await ledgerOf(id)).toHaveLength(0);
    const auto = await tx((t) => shareConsultationOutcomeIn(ctx(), t, id, SYSTEM_ACTOR, 'end'));
    expect(auto).toEqual({ entryIds: [], refused: 'many_projects' });
  });

  it('an order that ends with no answer writes nothing', async () => {
    const { x, y, xRef, yRef } = await twoCards();
    const id = await openOrder(x, y, xRef, yRef);
    await tx((t) => endConsultation(ctx(), t, id, 'no_answer', 'round_limit'));
    expect(await ledgerOf(id)).toHaveLength(0);
  });
});
