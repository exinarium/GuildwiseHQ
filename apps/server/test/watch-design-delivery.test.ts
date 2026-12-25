import { createHash, randomUUID } from 'node:crypto';
import { ANSWER_UNDO_WINDOW_MS } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepSubworkflows } from '../src/commands/subworkflows.ts';
import { deliverDuePendingAnswers } from '../src/push/direct-answers.ts';
import { resetWatchKeyLimiter } from '../src/watch/keys.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { designed, hireLeanTeam, leanPipeline, planned, resetLean } from './helpers/lean.ts';
import { cardRow } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, fullFields, type World } from './helpers/world.ts';

/**
 * A design approval answered from the watch, end to end (tests 2 and 8 of the design): the card at the design gate is a
 * routine item with Approve / Send back; the held answer is delivered through decideStepFromWatch, the closing event
 * carries the watch mark and the card thread says it came from the watch.
 */
let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
let secret: string;
let keyId: string;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false' },
    project: { workflowKey: 'code' },
    lean: true,
    designGate: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner();
  p = leanPipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

beforeEach(async () => {
  await freshState();
  await resetLean();
  resetWatchKeyLimiter();
  w.t.app.ctx.services.dispatcher.cooldown.clear();
  await q(`UPDATE projects SET design_gate=true WHERE id=$1`, [w.projectId]);
  await hireLeanTeam(w);
  await q('DELETE FROM desk_pending_answers');
  await q('DELETE FROM watch_prompts');
  await q('DELETE FROM device_keys');
  const orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
  secret = `gww_${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
  keyId = randomUUID();
  await q(
    `INSERT INTO device_keys (id, user_id, org_id, kind, label, key_hash, issued_with_passkey_id,
       issued_with_passkey_kind, created_at, expires_at)
     VALUES ($1,$2,$3,'watch_shortcut','Test Watch',$4,$5,'sign_in',$6,$7)`,
    [
      keyId,
      w.owner.id,
      orgId,
      createHash('sha256').update(secret).digest('hex'),
      randomUUID(),
      w.t.clock.now(),
      new Date(w.t.clock.now().getTime() + 30 * 24 * 3600_000),
    ],
  );
});

const auth = () => ({ authorization: `Bearer ${secret}` });

/** A card waiting at the design gate, with its open design approval on the Desk. */
async function cardAtDesignGate(title: string) {
  const card = await w.card({ title, fields: fullFields({ affectedAreas: 'apps/web/src/components/' }) });
  await p.run('Pia', planned());
  await p.run('Arc', designed(card.ref));
  await sweepSubworkflows(w.t.app.ctx);
  expect((await cardRow(card.id)).stage).toBe('design_gate');
  const [item] = await q(
    `SELECT id FROM desk_items WHERE $1 = ANY(affected_card_ids) AND subkind='approval_step'
       AND data ? 'design' AND status='open'`,
    [card.id],
  );
  expect(item).toBeTruthy();
  return { card, itemId: item!.id as string };
}

/** Asks the watch for items until it shows `itemId` (Not now on anything else). */
async function promptFor(itemId: string) {
  for (let i = 0; i < 10; i += 1) {
    const n = await w.t.req('GET', '/api/watch/v1/next', { headers: auth() });
    expect(n.status).toBe(200);
    if (!n.body.prompt) break;
    const [row] = await q('SELECT desk_item_id FROM watch_prompts WHERE id=$1', [n.body.prompt.promptId]);
    if (row?.desk_item_id === itemId) return n.body.prompt;
    await w.t.req('POST', '/api/watch/v1/answer', {
      headers: auth(),
      body: { promptId: n.body.prompt.promptId, notNow: true },
    });
  }
  throw new Error('the design approval never reached the watch');
}

async function answerAndDeliver(body: Record<string, unknown>) {
  const a = await w.t.req('POST', '/api/watch/v1/answer', { headers: auth(), body });
  expect(a.status).toBe(200);
  expect(a.body.kind).toBe('done');
  w.t.clock.advance(ANSWER_UNDO_WINDOW_MS);
  expect(await deliverDuePendingAnswers(w.t.app.ctx)).toBe(1);
  const [held] = await q('SELECT state, reason FROM desk_pending_answers');
  expect(held).toMatchObject({ state: 'delivered' });
}

async function watchThreadLines(cardId: string) {
  return q(
    `SELECT payload FROM events WHERE type='ThreadMessagePosted'
       AND payload->'data'->'watch'->>'deviceKeyId'=$1 AND payload->>'cardId'=$2`,
    [keyId, cardId],
  );
}

describe('design approval from the watch (tests 2, 8)', () => {
  it('Approve takes the card past the gate, with the watch mark and a card-thread line', async () => {
    const { card, itemId } = await cardAtDesignGate('watch approve');
    const prompt = await promptFor(itemId);
    expect(prompt.level).toBe('routine');
    expect(prompt.choices.map((c: { id: string; label: string }) => [c.id, c.label])).toEqual([
      ['approve', 'Approve'],
      ['reject', 'Send back'],
    ]);
    const [row] = await q('SELECT push_category FROM watch_prompts WHERE id=$1', [prompt.promptId]);
    expect(row?.push_category).toBe('owner_approvals');

    await answerAndDeliver({ promptId: prompt.promptId, choiceId: 'approve' });

    expect((await cardRow(card.id)).stage).not.toBe('design_gate');
    const [item] = await q('SELECT status FROM desk_items WHERE id=$1', [itemId]);
    expect(item?.status).not.toBe('open');
    const closing = await q(
      `SELECT type, payload FROM events WHERE payload->'watch'->>'deviceKeyId'=$1 AND payload->'watch'->>'promptId'=$2`,
      [keyId, prompt.promptId],
    );
    expect(closing.length).toBeGreaterThan(0);
    const lines = await watchThreadLines(card.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.payload.data.watch).toEqual({ promptId: prompt.promptId, deviceKeyId: keyId });
    expect(String(lines[0]!.payload.body)).toContain('Test Watch');
  });

  it('Send back with spoken words returns the card with those words', async () => {
    const { card, itemId } = await cardAtDesignGate('watch send back');
    const prompt = await promptFor(itemId);
    await answerAndDeliver({ promptId: prompt.promptId, words: 'send it back, cover the offline case' });

    const row = await cardRow(card.id);
    expect(row.stage).not.toBe('design_gate');
    expect(row.stage).not.toBe('build');
    const closing = await q(`SELECT payload FROM events WHERE payload->'watch'->>'promptId'=$1`, [
      prompt.promptId,
    ]);
    expect(closing.length).toBeGreaterThan(0);
    expect(JSON.stringify(closing.map((c) => c.payload))).toContain('cover the offline case');
    const lines = await watchThreadLines(card.id);
    expect(lines).toHaveLength(1);
    expect(String(lines[0]!.payload.body)).toContain('cover the offline case');
  });
});
