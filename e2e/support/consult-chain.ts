// Run with the server's tsx (`pnpm --filter @aom/server exec tsx <this file> <op> '<json input>'`): the agent side of the
// consultation chain, through the server's own commands (the ones `aom question`, `aom consult ask` and a consult
// shift's `aom consult answer|agree|decide|no-answer` reach over the runner gateway). The running e2e server does the
// rest (routing, dispatch, the chain to Ada and the owner). Prints one JSON line: the result, or `{ "error": ... }`.
//
//   card-shift { orgId, agentId, cardId }            a running card shift of the agent that holds the card
//   ask        { shiftId, params }                   `aom consult ask` from that shift (consultAskRpc)
//   raise      { shiftId, text, topic? }             `aom question` from that shift (raiseQuestion)
//   turn       { consultationId, agentId }           the next consult turn of the agent (its consult shift)
//   report     { shiftId, report }                   the agent's consult report in that shift (applyConsultReport)

import { randomUUID } from 'node:crypto';
import { createApp } from '../../apps/server/src/app.ts';
import {
  applyConsultReport,
  markConsultationDispatched,
} from '../../apps/server/src/commands/consultations.ts';
import { raiseQuestion } from '../../apps/server/src/commands/questions.ts';
import { loadConfig } from '../../apps/server/src/config.ts';
import { one } from '../../apps/server/src/db/sql.ts';
import { withAppendTx } from '../../apps/server/src/db/tx.ts';
import { consultAskRpc } from '../../apps/server/src/runner-gateway/consult-rpc.ts';
import { serverClock } from './server-clock.ts';

const op = process.argv[2] ?? '';
const input = JSON.parse(process.argv[3] ?? '{}');
const app = await createApp(loadConfig(), { background: false, clock: await serverClock() });
const pool = app.ctx.pool;

/**
 * The shift holds its card, as a running build shift does. The e2e server's sweeper releases a claim its runner does not
 * know about, so this is set again right before each question.
 */
async function holdCard(shiftId: string): Promise<void> {
  await pool.query(`UPDATE shifts SET status='running', ended_at=NULL WHERE id=$1`, [shiftId]);
  await pool.query(
    `UPDATE cards c SET claim_id=$2, claimed_by_agent_id=s.agent_id, claim_workstation_id=s.workstation_id,
            claim_shift_id=s.id, claimed_at=$3, lease_expires_at=$3::timestamptz + interval '2 hours', status='claimed'
       FROM shifts s WHERE s.id=$1 AND c.id = s.card_id`,
    [shiftId, randomUUID(), app.ctx.clock.now()],
  );
}

async function run(): Promise<unknown> {
  if (op === 'card-shift') {
    const agent = await one(pool, 'SELECT workstation_id FROM agents WHERE id=$1', [input.agentId]);
    const id = randomUUID();
    await pool.query(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, started_at)
       VALUES ($1,$2,$3,$4,$5,'card','build','running','mock','mock',$6)`,
      [id, input.orgId, input.agentId, agent?.workstation_id, input.cardId, app.ctx.clock.now()],
    );
    await holdCard(id);
    return { shiftId: id };
  }
  if (op === 'ask') {
    const shift = await one(pool, 'SELECT * FROM shifts WHERE id=$1', [input.shiftId]);
    const [ok, result, error] = await consultAskRpc(app.ctx, shift as never, input.params);
    return { ok, result: result ?? null, error: error ?? null };
  }
  if (op === 'raise') {
    await holdCard(input.shiftId);
    const shift = await one(pool, 'SELECT * FROM shifts WHERE id=$1', [input.shiftId]);
    const card = await one(pool, 'SELECT * FROM cards WHERE id=$1', [shift?.card_id]);
    const agent = await one(pool, 'SELECT * FROM agents WHERE id=$1', [shift?.agent_id]);
    const r = await withAppendTx(pool, (tx) =>
      raiseQuestion(
        app.ctx,
        tx,
        shift as never,
        card as never,
        agent as never,
        {
          kind: 'question',
          text: input.text,
          options: input.options ?? ['Yes', 'No'],
          recommend: 0,
          doing: 'building the card',
          blocking: true,
          force: true,
          wait: false,
          converts: false,
          ...(input.topic ? { topic: input.topic } : {}),
        } as never,
      ),
    );
    const item = await one(
      pool,
      'SELECT id FROM desk_items WHERE card_id=$1 ORDER BY created_at DESC LIMIT 1',
      [card?.id],
    );
    return { ...(r as object), deskItemId: item?.id ?? null };
  }
  if (op === 'turn') {
    const agent = await one(pool, 'SELECT org_id, workstation_id FROM agents WHERE id=$1', [input.agentId]);
    const id = randomUUID();
    await pool.query(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
       VALUES ($1,$2,$3,$4,'consult','running','mock','mock',$6,$5)`,
      [id, agent?.org_id, input.agentId, agent?.workstation_id, input.consultationId, app.ctx.clock.now()],
    );
    await withAppendTx(pool, (tx) =>
      markConsultationDispatched(app.ctx, tx, input.consultationId, id, input.agentId),
    );
    return { shiftId: id };
  }
  if (op === 'report') {
    const shift = await one(pool, 'SELECT * FROM shifts WHERE id=$1', [input.shiftId]);
    return withAppendTx(pool, (tx) =>
      applyConsultReport(app.ctx, tx, { kind: 'consult', ...input.report } as never, shift as never),
    );
  }
  throw new Error(`unknown op ${op}`);
}

try {
  console.log(JSON.stringify(await run()));
} catch (err) {
  const e = err as { status?: number; code?: string; message?: string };
  console.log(
    JSON.stringify({ error: { status: e.status ?? null, code: e.code ?? null, message: e.message } }),
  );
} finally {
  await app.close();
}
