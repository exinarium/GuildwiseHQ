import { randomUUID } from 'node:crypto';
import { CONSULT_CHAIN_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { markConsultationDispatched, recordAnswererReport } from '../src/commands/consultations.ts';
import { raiseQuestion } from '../src/commands/questions.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, markOnline, type World } from './helpers/world.ts';

/**
 * The owner-question count on a seeded scenario (test plan of the consultation chain): the same card questions,
 * asked through the real entry (`raiseQuestion`), once with no colleague who can take them and once with the chain
 * (a colleague answers what it can; only what nobody can answer and owner-only decisions reach the owner). Two of
 * the questions are code questions with an owner-only keyword ("permissions check", "redact secrets"): the keyword
 * classifier sends them to the owner although a colleague could answer them, and the count shows that cost.
 * Needs the test database.
 */
let w: World;
let orgId: string;
let ann: string;
let ivan: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
  ann = (await w.hire('Ann', 'builder', 'junior')).id;
  ivan = (await w.hire('Ivan', 'builder', 'senior')).id;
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

type Fate = 'answered' | 'no_answer' | 'owner_only' | 'owner_only_false_positive';
/** The seeded questions and what a colleague does with each when the chain can reach one. */
const SEEDED: ReadonlyArray<{ text: string; fate: Fate }> = [
  { text: 'Does the cache key in src/cache.ts include the tenant id?', fate: 'answered' },
  { text: 'Which function parses the webhook body, parse() or decode()?', fate: 'answered' },
  { text: 'Should the retry loop wait 5 or 10 seconds between attempts?', fate: 'answered' },
  { text: 'Is the old import script in tools/ still used by anything?', fate: 'no_answer' },
  { text: 'May we raise the monthly budget for the test site?', fate: 'owner_only' },
  {
    text: 'Does the permissions check in authz.ts run before the cache lookup?',
    fate: 'owner_only_false_positive',
  },
  {
    text: 'Should the log formatter redact secrets before it writes the line?',
    fate: 'owner_only_false_positive',
  },
];

/** Raises `text` as a card question of a fresh card claimed by Ann, from her running card shift. */
async function ask(text: string, tag: string): Promise<string> {
  const card = await w.card({ title: `Card ${tag}` });
  const shiftId = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, started_at)
     VALUES ($1,$2,$3,$4,$5,'card','build','running','mock','mock',now())`,
    [shiftId, orgId, ann, w.workstationId, card.id],
  );
  await q(
    `UPDATE cards SET claim_id=$2, claimed_by_agent_id=$3, claim_workstation_id=$4, claim_shift_id=$5,
            claimed_at=now(), lease_expires_at=now() + interval '1 hour', status='claimed' WHERE id=$1`,
    [card.id, randomUUID(), ann, w.workstationId, shiftId],
  );
  const shift = (await q('SELECT * FROM shifts WHERE id=$1', [shiftId]))[0]!;
  const cardRow = (await q('SELECT * FROM cards WHERE id=$1', [card.id]))[0]!;
  const agent = (await q('SELECT * FROM agents WHERE id=$1', [ann]))[0]!;
  const r = await tx((t) =>
    raiseQuestion(ctx(), t, shift, cardRow, agent, {
      kind: 'question',
      text,
      options: ['Yes', 'No'],
      recommend: 0,
      doing: 'building the card',
      blocking: true,
      force: true,
      wait: false,
      converts: false,
    }),
  );
  expect(r.accepted, r.error).toBe(true);
  const item = (
    await q('SELECT id FROM desk_items WHERE card_id=$1 ORDER BY created_at DESC LIMIT 1', [card.id])
  )[0]!;
  return item.id as string;
}

/** Ivan takes the colleague step of `deskItemId` and answers it, or says he cannot. */
async function colleagueTurn(deskItemId: string, op: 'answer' | 'no_answer'): Promise<void> {
  const c = (
    await q(`SELECT id FROM consultations WHERE desk_item_id=$1 AND status <> 'ended'`, [deskItemId])
  )[0];
  expect(c, `a colleague consultation carries ${deskItemId}`).toBeTruthy();
  const shiftId = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, consultation_id)
     VALUES ($1,$2,$3,$4,'consult','running','mock','mock',now(),$5)`,
    [shiftId, orgId, ivan, w.workstationId, c!.id],
  );
  await tx((t) => markConsultationDispatched(ctx(), t, c!.id as string, shiftId, ivan));
  await tx((t) =>
    recordAnswererReport(ctx(), t, {
      consultationId: c!.id as string,
      shiftId,
      agentId: ivan,
      op,
      parts: [
        { kind: 'text', text: op === 'answer' ? 'Yes; see the code.' : 'I cannot tell from the code.' },
      ],
    }),
  );
}

const beforeIds: string[] = [];
const ownerItems = async (ids: string[]) =>
  q(`SELECT id, data FROM desk_items WHERE id = ANY($1::uuid[]) AND routed_to='manager'`, [ids]);

describe('owner questions before and after the chain, on a seeded scenario', () => {
  it('no colleague can take them: every seeded question reaches the owner', async () => {
    // the colleague's workstation is offline: nobody is free, as for most of the 201 owner questions in 7 days
    await q('UPDATE workstations SET connected=false WHERE id=$1', [w.workstationId]);
    const ids: string[] = [];
    for (const [i, s] of SEEDED.entries()) ids.push(await ask(s.text, `before-${i}`));
    expect(await q('SELECT id FROM consultations WHERE desk_item_id = ANY($1::uuid[])', [ids])).toHaveLength(
      0,
    );
    const owner = await ownerItems(ids);
    expect(owner).toHaveLength(SEEDED.length);
    beforeIds.push(...ids);
  });

  it('with the chain only the unanswered and the owner-only questions reach the owner', async () => {
    // the owner dealt with the first round (an open item with the same text would take the new question as a duplicate)
    await q(`UPDATE desk_items SET status='answered' WHERE id = ANY($1::uuid[])`, [beforeIds]);
    await markOnline(w.t, w.workstationId);
    const items: Array<{ id: string; fate: Fate }> = [];
    for (const [i, s] of SEEDED.entries()) {
      const id = await ask(s.text, `after-${i}`);
      items.push({ id, fate: s.fate });
      // the colleague takes each step as it comes (the organization's open-consultation limit stays free)
      if (s.fate === 'answered') await colleagueTurn(id, 'answer');
      if (s.fate === 'no_answer') await colleagueTurn(id, 'no_answer');
    }
    const owner = await ownerItems(items.map((i) => i.id));
    const ownerIds = new Set(owner.map((o) => o.id as string));
    const reached = (f: Fate) => items.filter((i) => i.fate === f && ownerIds.has(i.id)).length;
    // a colleague's answer never reaches the owner
    expect(reached('answered')).toBe(0);
    // what the colleague could not answer goes on (no Ada here: to the owner)
    expect(reached('no_answer')).toBe(1);
    // owner-only decisions go straight to the owner, never through a colleague
    expect(reached('owner_only')).toBe(1);
    // the false positives of the keyword classifier: code questions sent to the owner
    expect(reached('owner_only_false_positive')).toBe(2);
    const fp = owner.filter((o) =>
      items.some((i) => i.id === o.id && i.fate === 'owner_only_false_positive'),
    );
    expect(fp.map((o) => o.data.ownerOnly?.category).sort()).toEqual(['members', 'secrets']);
    const carried = await q('SELECT desk_item_id FROM consultations WHERE desk_item_id = ANY($1::uuid[])', [
      items.filter((i) => i.fate.startsWith('owner_only')).map((i) => i.id),
    ]);
    expect(carried).toHaveLength(0);
    // before: 7 of 7 reach the owner; after: 4 of 7 (2 of them only because of the keyword false positives)
    expect(owner).toHaveLength(4);
    expect(owner.length).toBeLessThan(SEEDED.length);
  });
});
