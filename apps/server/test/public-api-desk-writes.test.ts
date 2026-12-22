import { randomUUID } from 'node:crypto';
import { NEVER_BY_KEY_CODES } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refusalOfDeskRow } from '../src/commands/org-key-actions.ts';
import { recheckInTx } from '../src/routes/public-api/desk-writes.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
let seq = 0;
const call = (
  secret: string,
  url: string,
  body: unknown,
  idem?: string,
  extra: Record<string, string> = {},
) =>
  w.t.req('POST', url, {
    headers: {
      authorization: `Bearer ${secret}`,
      'idempotency-key': idem ?? `desk-${Date.now()}-${++seq}`,
      ...extra,
    },
    body,
  });

beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const mint = async (scopes: string[], projectIds = [w.projectId]) => {
  const r = await w.t.req('POST', '/api/org/api-keys', {
    cookie: w.owner.cookie,
    body: { name: `d-${Math.random().toString(36).slice(2, 8)}`, scopes, projectIds },
  });
  expect(r.status).toBe(201);
  return r.body as { key: { id: string; name: string }; secret: string };
};

async function deskItem(kind: string, subkind: string | null, policy = 'any_manager', blockCard = false) {
  const card = await w.card({ title: `Desk ${subkind ?? kind}` });
  await q(`UPDATE cards SET decision_policy=$2 WHERE id=$1`, [card.id, policy]);
  const id = randomUUID();
  await q(
    `INSERT INTO desk_items (id, org_id, project_id, card_id, kind, subkind, status, title, created_at, updated_at)
     SELECT $1, org_id, project_id, id, $3, $4, 'open', 'Needs a decision', now(), now() FROM cards WHERE id=$2`,
    [id, card.id, kind, subkind],
  );
  if (blockCard) {
    await q(`UPDATE cards SET status='blocked' WHERE id=$1`, [card.id]);
    await q(`INSERT INTO card_blockers (card_id, desk_item_id) VALUES ($1,$2)`, [card.id, id]);
  }
  return { id, cardId: card.id as string };
}

const statusOf = async (id: string) =>
  (await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]?.status as string;
const countEvents = async (type: string, id: string) =>
  (
    await q(`SELECT count(*)::int AS n FROM events WHERE type=$1 AND payload->>'deskItemId'=$2`, [type, id])
  )[0]?.n as number;
const idemRows = async (keyId: string) =>
  (await q('SELECT count(*)::int AS n FROM api_idempotency WHERE key_id=$1', [keyId]))[0]?.n as number;

describe('POST /api/v1/desk/{itemId}/answer', () => {
  it('closes an answerable item as the web answer does, marked as outside content', async () => {
    const { key, secret } = await mint(['desk:answer:environment']);
    const item = await deskItem('question', 'environment_problem', 'any_manager', true);
    const r = await call(secret, `/api/v1/desk/${item.id}/answer`, { answer: 'restarted it' });
    expect(r.status).toBe(200);
    expect(r.body.item).toMatchObject({ id: item.id });
    expect(r.body.unblockedCardIds).toEqual([item.cardId]);
    expect(await statusOf(item.id)).toBe('answered');
    expect(await countEvents('QuestionAnswered', item.id)).toBe(1);
    const ledger = (
      await q('SELECT scope, outside FROM ledger_entries WHERE id=$1', [r.body.ledgerEntryId])
    )[0];
    expect(ledger?.scope).toBe('decision');
    expect(ledger?.outside).toEqual({ source: 'api_key', keyId: key.id });
    const ev = (
      await q(`SELECT payload FROM events WHERE type='LedgerEntryAdded' AND payload->>'entryId'=$1`, [
        r.body.ledgerEntryId,
      ])
    )[0];
    expect(ev?.payload.outside).toEqual({ source: 'api_key', keyId: key.id });
    const card = (await q('SELECT status FROM cards WHERE id=$1', [item.cardId]))[0];
    expect(card?.status).not.toBe('blocked');
  });

  it('refuses an item the operator may not answer (owner-only card) with the command 403; the item stays open', async () => {
    const { secret } = await mint(['desk:answer:all']);
    const item = await deskItem('question', null, 'owner_only');
    const r = await call(secret, `/api/v1/desk/${item.id}/answer`, { answer: 'yes' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('forbidden');
    expect(await statusOf(item.id)).toBe('open');
    expect(await countEvents('QuestionAnswered', item.id)).toBe(0);
  });

  it('an unknown item or one without a project is a 404 desk_item_not_found', async () => {
    const { secret } = await mint(['desk:answer:all']);
    const item = await deskItem('question', null);
    const orgLevel = randomUUID();
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, kind, status, title, created_at, updated_at)
       SELECT $1, org_id, NULL, 'question', 'open', 'Org level', now(), now() FROM projects WHERE id=$2`,
      [orgLevel, w.projectId],
    );
    for (const id of [orgLevel, randomUUID()]) {
      const r = await call(secret, `/api/v1/desk/${id}/answer`, { answer: 'x' });
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('desk_item_not_found');
    }
    expect(await statusOf(item.id)).toBe('open');
    expect(await statusOf(orgLevel)).toBe('open');
  });

  it('a non-environment item with an environment-only key is 403 insufficient_scope and stores nothing', async () => {
    const { key, secret } = await mint(['desk:answer:environment']);
    const item = await deskItem('question', null);
    const r = await call(secret, `/api/v1/desk/${item.id}/answer`, { answer: 'yes' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('insufficient_scope');
    expect(r.body.error.details).toEqual({ required: 'desk:answer:all' });
    expect(await statusOf(item.id)).toBe('open');
    expect(await idemRows(key.id)).toBe(0);
  });

  it.each([
    ['question', 'ceo_decision'],
    ['escalation', 'manual_qa'],
    ['approval', 'recipe_approval'],
    ['approval', 'devops'],
    ['question', 'workstation_hold'],
  ])('a %s/%s item is refused with never_by_key, whatever the request says', async (kind, subkind) => {
    const { key, secret } = await mint(['desk:answer:all']);
    const item = await deskItem(kind, subkind);
    const expected = refusalOfDeskRow(
      { kind, subkind, data: null },
      { effectiveScopes: ['desk:answer:all'] },
    );
    expect(expected).not.toBeNull();
    expect(NEVER_BY_KEY_CODES).toContain(expected?.reason);
    const bodies: Array<[string, unknown]> = [
      ['answer', { answer: 'yes' }],
      ['resolve', { resolution: 'approved' }],
      ['dismiss', {}],
    ];
    for (const [verb, body] of bodies) {
      const r = await call(secret, `/api/v1/desk/${item.id}/${verb}?force=true`, body, undefined, {
        'x-never-list': 'off',
        'x-aom-device': 'passkey',
      });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('never_by_key');
      expect(r.body.error.details.reason).toBe(expected?.reason);
    }
    expect(await statusOf(item.id)).toBe('open');
    expect(await countEvents('QuestionAnswered', item.id)).toBe(0);
    expect(await countEvents('DeskItemResolved', item.id)).toBe(0);
    expect(await idemRows(key.id)).toBe(0);
  });

  it('refuses ledger, remember, editedBody and passkey fields with a 400; nothing is appended', async () => {
    const { secret } = await mint(['desk:answer:all']);
    const item = await deskItem('question', null);
    for (const extra of [
      { ledger: { scope: 'standing_order' } },
      { remember: true },
      { editedBody: 'x' },
      { passkey: {} },
    ]) {
      const r = await call(secret, `/api/v1/desk/${item.id}/answer`, { answer: 'yes', ...extra });
      expect(r.status).toBe(400);
    }
    expect(await countEvents('QuestionAnswered', item.id)).toBe(0);
  });

  it('the same Idempotency-Key acts once; another body with it is 422', async () => {
    const { secret } = await mint(['desk:answer:all']);
    const item = await deskItem('question', null);
    const idem = `once-${randomUUID()}`;
    const a = await call(secret, `/api/v1/desk/${item.id}/answer`, { answer: 'go' }, idem);
    const b = await call(secret, `/api/v1/desk/${item.id}/answer`, { answer: 'go' }, idem);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body).toEqual(a.body);
    const c = await call(secret, `/api/v1/desk/${item.id}/answer`, { answer: 'other' }, idem);
    expect(c.status).toBe(422);
    expect(c.body.error.code).toBe('idempotency_key_reused');
    expect(await countEvents('QuestionAnswered', item.id)).toBe(1);
  });
});

describe('POST /api/v1/desk/{itemId}/resolve and /dismiss', () => {
  it('acknowledges an alert and dismisses a question, answering the DeskItem', async () => {
    const { secret } = await mint(['desk:answer:all']);
    // A notice whose close does nothing else is routine; a bare alert is unlisted, so passkey-level.
    const alert = await deskItem('alert', 'digest');
    const r = await call(secret, `/api/v1/desk/${alert.id}/resolve`, {
      resolution: 'acknowledged',
      note: 'seen',
    });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: alert.id });
    expect(await statusOf(alert.id)).not.toBe('open');
    expect(await countEvents('DeskItemResolved', alert.id)).toBe(1);

    const question = await deskItem('question', null);
    const d = await call(secret, `/api/v1/desk/${question.id}/dismiss`, { note: 'not needed' });
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ id: question.id });
    expect(await statusOf(question.id)).toBe('dismissed');
  });
});

describe('the in-transaction re-check', () => {
  it('throws on a row that became a never-list item and passes an allowed one', async () => {
    const key = { effectiveScopes: ['desk:answer:all', 'desk:answer:environment'] } as never;
    const ctx = w.t.app.ctx;
    const allowed = await deskItem('question', null);
    await expect(recheckInTx(key, allowed.id)(ctx.pool as never)).resolves.toBeUndefined();
    await q(`UPDATE desk_items SET subkind='ceo_decision' WHERE id=$1`, [allowed.id]);
    await expect(recheckInTx(key, allowed.id)(ctx.pool as never)).rejects.toMatchObject({
      status: 403,
      code: 'never_by_key',
    });
    await expect(recheckInTx(key, randomUUID())(ctx.pool as never)).rejects.toMatchObject({
      code: 'never_by_key',
      details: { reason: 'passkey_level' },
    });
    const env = { effectiveScopes: ['desk:answer:environment'] } as never;
    const plain = await deskItem('question', null);
    await expect(recheckInTx(env, plain.id)(ctx.pool as never)).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
  });
});
