import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember } from './helpers/members.ts';
import { passkeyChallenge, passkeyFor, signChallenge } from './helpers/passkey-proof.ts';
import { cardRow, DIFF_LARGE, eventsOfType, hireTeam, pipeline, testPass } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Passkey approval of a merge (GWP-259): the challenge is bound to the exact commit, the server verifies the assertion and
 * spends the challenge, and a version that moved after the prompt is refused as stale. Every refusal is in the audit trail.
 */
let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

/** A large card waiting for the merge approval on the Desk, at commit SHA1. */
async function mergeItem(title: string) {
  await freshState();
  await hireTeam(w, { reviewers: ['Rex', 'Ria'] });
  const card = await w.card({ title });
  await p.run('Bea', { kind: 'outcome', outcomeId: 'handoff', note: 'x', data: {} }, DIFF_LARGE);
  await p.run('Rex', { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: { score: 4 } });
  await p.run('Ria', { kind: 'outcome', outcomeId: 'approve', note: 'ok', data: { score: 4 } });
  await p.run('Tess', testPass());
  // The verdicts are bound to the commit they judged: move them with the head, or finalize lapses the review.
  await q('UPDATE cards SET head_sha=$2, reviewed_sha=$2, tested_sha=$2 WHERE id=$1', [card.id, SHA1]);
  const out = await ok<any>(
    w.t.req('POST', `/api/cards/${card.id}/finalize`, { cookie: w.owner.cookie, body: {} }),
  );
  expect(out.gate).toBeUndefined();
  expect(out.state).toBe('awaiting_approval');
  expect(out.deskItemId).toEqual(expect.any(String));
  return { card, itemId: out.deskItemId as string };
}

const resolve = (itemId: string, body: Record<string, unknown>, cookie = w.owner.cookie) =>
  w.t.req('POST', `/api/desk/${itemId}/resolve`, { cookie, body });
const audit = async (itemId: string) =>
  (await eventsOfType('DeskPasskeyApprovalChecked')).filter((e) => e.deskItemId === itemId);
const queued = async () => q(`SELECT 1 FROM runner_commands WHERE type='finalize.execute'`);

describe('passkey approval of a merge', () => {
  it('shows the item as needing a passkey, with the commit it would sign', async () => {
    const { itemId } = await mergeItem('Shows passkey');
    const d = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
    const item = d.items.find((i: any) => i.id === itemId);
    expect(item).toMatchObject({ level: 'passkey', passkeyApproval: { versionLabel: SHA1.slice(0, 7) } });
  });

  it('approves with a passkey bound to the commit, never asking for a password or code, and lands only that commit', async () => {
    const { card, itemId } = await mergeItem('Approves');
    const res = await resolve(itemId, { resolution: 'approved', ...(await passkeyFor(w, itemId)) });
    expect(res.status).toBe(200);
    const cmds = await q(`SELECT payload FROM runner_commands WHERE type='finalize.execute'`);
    expect(cmds).toHaveLength(1);
    expect((cmds[0]!.payload as any).expectedSha).toBe(SHA1);
    expect((await cardRow(card.id)).finalize_state).toBe('running');
    const a = await audit(itemId);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ outcome: 'approved', userId: w.owner.id, versionLabel: SHA1.slice(0, 7) });
    const [row] = await q(`SELECT sign_count FROM workstation_passkeys WHERE user_id=$1`, [w.owner.id]);
    expect(Number(row!.sign_count)).toBeGreaterThan(0);
  });

  it('refuses an approval without a passkey (no step-up) and leaves the item open', async () => {
    const { itemId } = await mergeItem('No proof');
    const res = await resolve(itemId, { resolution: 'approved' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('passkey_required');
    expect(await queued()).toHaveLength(0);
    expect((await audit(itemId))[0]).toMatchObject({ outcome: 'refused', reason: 'passkey_required' });
  });

  it('refuses as stale when the commit changed after the prompt; nothing is merged and the audit says why', async () => {
    const { card, itemId } = await mergeItem('Stale');
    const ch = await passkeyChallenge(w, itemId);
    expect(ch.versionLabel).toBe(SHA1.slice(0, 7));
    await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, SHA2]);
    const res = await resolve(itemId, { resolution: 'approved', ...(await signChallenge(w, ch)) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('approval_stale');
    expect(res.body.error.details).toMatchObject({ versionLabel: SHA2.slice(0, 7) });
    expect(await queued()).toHaveLength(0);
    expect((await q('SELECT status FROM desk_items WHERE id=$1', [itemId]))[0]!.status).toBe('open');
    expect((await audit(itemId))[0]).toMatchObject({ outcome: 'refused', reason: 'stale' });
    // approving again shows the new version and a new challenge bound to it
    const again = await passkeyChallenge(w, itemId);
    expect(again.versionLabel).toBe(SHA2.slice(0, 7));
    expect(again.versionHash).not.toBe(ch.versionHash);
    const ok2 = await resolve(itemId, { resolution: 'approved', ...(await signChallenge(w, again)) });
    expect(ok2.status).toBe(200);
    expect(
      ((await q(`SELECT payload FROM runner_commands WHERE type='finalize.execute'`))[0]!.payload as any)
        .expectedSha,
    ).toBe(SHA2);
  });

  it('refuses a replayed challenge and records it', async () => {
    const { itemId } = await mergeItem('Replay');
    const ch = await passkeyChallenge(w, itemId);
    const signed = await signChallenge(w, ch);
    await q('UPDATE cards SET head_sha=$2 WHERE id=(SELECT card_id FROM desk_items WHERE id=$1)', [
      itemId,
      SHA2,
    ]);
    expect((await resolve(itemId, { resolution: 'approved', ...signed })).status).toBe(409);
    const replay = await resolve(itemId, { resolution: 'approved', ...signed });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('passkey_challenge_used');
    expect((await audit(itemId)).map((e) => e.reason)).toEqual(['stale', 'replayed']);
  });

  it('refuses an expired challenge', async () => {
    const { itemId } = await mergeItem('Expired');
    const ch = await passkeyChallenge(w, itemId);
    const signed = await signChallenge(w, ch);
    await q(`UPDATE desk_passkey_challenges SET expires_at = now() - interval '1 minute' WHERE id=$1`, [
      ch.challengeId,
    ]);
    const res = await resolve(itemId, { resolution: 'approved', ...signed });
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('passkey_challenge_expired');
    expect((await audit(itemId))[0]).toMatchObject({ outcome: 'refused', reason: 'expired' });
  });

  it('refuses another item’s challenge and another person’s challenge', async () => {
    const a = await mergeItem('Item A');
    const ch = await passkeyChallenge(w, a.itemId);
    const signed = await signChallenge(w, ch);
    const b = await mergeItem('Item B');
    const wrongItem = await resolve(b.itemId, { resolution: 'approved', ...signed });
    expect(wrongItem.status).toBe(409);
    expect(wrongItem.body.error.code).toBe('passkey_wrong_item');
    expect((await audit(b.itemId))[0]).toMatchObject({ outcome: 'refused', reason: 'wrong_item' });

    const chB = await passkeyChallenge(w, b.itemId);
    const signedB = await signChallenge(w, chB);
    const m = await addMember(w, 'other');
    const other = await resolve(b.itemId, { resolution: 'approved', ...signedB }, m.cookie);
    expect(other.status).toBe(403);
    expect((await audit(b.itemId)).at(-1)).toMatchObject({
      outcome: 'refused',
      reason: 'wrong_user',
      userId: m.id,
    });
  });

  it('refuses a challenge when the person has no passkey', async () => {
    const { itemId } = await mergeItem('No passkey');
    const m = await w.t.userSession(uniqueEmail('nopasskey'));
    const res = await w.t.req('POST', `/api/desk/${itemId}/passkey/challenge`, {
      cookie: m.cookie,
      body: {},
    });
    expect([403, 404]).toContain(res.status);
    const mine = await ok<any>(w.t.req('GET', '/api/me/approval-passkeys', { cookie: m.cookie }));
    expect(mine.passkeys).toEqual([]);
  });

  it('refuses a bad signature', async () => {
    const { itemId } = await mergeItem('Bad signature');
    const signed = await passkeyFor(w, itemId);
    const sig = Buffer.from(signed.passkey.signature, 'base64url');
    sig[sig.length - 1] = (sig[sig.length - 1] ?? 0) ^ 0xff;
    const res = await resolve(itemId, {
      resolution: 'approved',
      passkey: { ...signed.passkey, signature: sig.toString('base64url') },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('passkey_invalid');
    expect((await audit(itemId))[0]).toMatchObject({ outcome: 'refused', reason: 'bad_signature' });
  });

  it('records a passkey approval as made with the passkey, even from a phone', async () => {
    const { itemId } = await mergeItem('Device');
    const res = await w.t.req('POST', `/api/desk/${itemId}/resolve`, {
      cookie: w.owner.cookie,
      body: { resolution: 'approved', ...(await passkeyFor(w, itemId)) },
      headers: { 'x-aom-device': 'phone' },
    });
    expect(res.status).toBe(200);
    const [row] = await q('SELECT decided_device FROM desk_items WHERE id=$1', [itemId]);
    expect(row!.decided_device).toBe('passkey');
  });

  it('a rejection without a passkey keeps the device of the screen', async () => {
    const { itemId } = await mergeItem('Device reject');
    const res = await w.t.req('POST', `/api/desk/${itemId}/resolve`, {
      cookie: w.owner.cookie,
      body: { resolution: 'rejected', note: 'not yet' },
      headers: { 'x-aom-device': 'phone' },
    });
    expect(res.status).toBe(200);
    const [row] = await q('SELECT decided_device FROM desk_items WHERE id=$1', [itemId]);
    expect(row!.decided_device).toBe('phone');
  });

  it('rejecting needs no passkey', async () => {
    const { itemId } = await mergeItem('Reject');
    const res = await resolve(itemId, { resolution: 'rejected', note: 'not yet' });
    expect(res.status).toBe(200);
  });
});
