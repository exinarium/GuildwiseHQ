import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ownerRequested } from '../src/ceo/engine.ts';
import { Browser } from './helpers/browser.ts';
import { act, appoint, ceo, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/** An owner's own chat request is exempt from the per-subject daily limit; the hourly cap and the never-list stay. */
let w: World;
let threadId: string;
let r: FakeRunner;
let b: Browser;
const FULL_POWER = ['ceo:1', 'ceo-full-power:1'];
const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await appoint(w);
  threadId = (await ok<any>(owner('POST', '/api/ceo/chat'))).threadId;
  r = await w.connectRunner({ capabilities: FULL_POWER });
  await keepOnline(w);
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    w.workstationId,
    FULL_POWER,
  ]);
  b = await Browser.open(w.baseUrl, w.owner.cookie);
  await b.hello();
});
afterAll(async () => {
  b.close();
  r.close();
  await w.t.close();
  await closeAdminPool();
});

let seq = 0;
let current: any;
async function openTurn() {
  const text = `batch ${++seq}`;
  b.send({ type: 'chat.send', threadId, body: text, clientMsgId: `m-${seq}-${Math.random()}` });
  current = (await r.waitFor('chat.start', (f: any) => f.message === text)) as any;
  return current;
}
const finish = async (start: any) => {
  r.send('chat.done', {
    chatId: start.chatId,
    threadId: start.threadId,
    messageText: 'done',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    runtimeSessionId: 'sess-x',
  });
  await until(
    async () =>
      (await q(`SELECT 1 FROM ceo_turns WHERE id=$1 AND status='done'`, [start.chatId])).length === 1,
    5000,
    'turn done',
  );
};
async function endWake(shiftId: string) {
  const { reportId } = r.report(shiftId, {
    kind: 'outcome',
    outcomeId: 'ceo_done',
    note: 'done',
    data: { summary: 'handled' },
  });
  await r.waitFor('shift.report.result', (f: any) => f.reportId === reportId);
  r.ended(shiftId, 'reported');
  await r.barrier();
}
afterEach(async () => {
  if (!current) return;
  const open = (await q(`SELECT 1 FROM ceo_turns WHERE id=$1 AND status='running'`, [current.chatId])).length;
  if (open) await finish(current).catch(() => undefined);
  current = undefined;
});

describe('ownerRequested', () => {
  const base = { scopeId: 's', untrusted: false };
  it('is true only for an owner chat turn the server recorded', () => {
    expect(ownerRequested({ ...base, kind: 'owner', chatThreadId: 't', turnId: 'x' })).toBe(true);
    expect(ownerRequested({ ...base, kind: 'owner', chatThreadId: 't' })).toBe(false);
    expect(ownerRequested({ ...base, kind: 'wake', turnId: 'x' })).toBe(false);
    expect(ownerRequested({ ...base, kind: 'wake', untrusted: true })).toBe(false);
    expect(
      ownerRequested({
        ...base,
        kind: 'order',
        turnId: 'x',
        order: { entryId: 'e', versionHash: 'h', covers: [] },
      }),
    ).toBe(false);
    expect(ownerRequested({ ...base, kind: 'owner', turnId: 'x', untrusted: true })).toBe(false);
    expect(ownerRequested({ ...base, turnId: 'x', acceptedFrom: 'rec' })).toBe(false);
  });
});

describe('an owner-requested batch', () => {
  it("runs past the per-subject limit; the same actions on the CEO's own are capped and not used up by the batch", async () => {
    const card = await w.card({ title: 'Batch' });
    const start = await openTurn();
    for (const to of [1, 2, 3, 4, 5, 6]) {
      const resp = await act(r, start.chatId, 'priority', { card: card.ref, to });
      expect(resp.result.status).toBe('executed');
    }
    await finish(start);

    // the CEO on its own: the owner's six do not count, so three run and the fourth is capped
    await wakeNow(w);
    const wake = await startCeoShift(w, r, r.received.length);
    for (const to of [7, 8, 9])
      expect((await act(r, wake.shiftId, 'priority', { card: card.ref, to })).result.status).toBe('executed');
    const fourth = (await act(r, wake.shiftId, 'priority', { card: card.ref, to: 1 })).result;
    expect(fourth.status).toBe('recommended');
    expect(fourth.message).toContain('"Actions per subject per day" is 3');
    expect(fourth.message).toContain('CEO settings > Authority');
    await endWake(wake.shiftId);
  });

  it('is still stopped by the hourly cap, and the message names that limit', async () => {
    const card = await w.card({ title: 'Hourly' });
    const used = Number(
      (
        await q(
          `SELECT count(*) AS n FROM ceo_actions WHERE mode='decided' AND created_at > now() - interval '1 hour'`,
        )
      )[0]!.n,
    );
    const pol = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy;
    pol.limits.maxActionsPerHour = used + 2;
    await ok(owner('PUT', '/api/ceo/policy', { policy: pol }));
    const start = await openTurn();
    for (const to of [1, 2])
      expect((await act(r, start.chatId, 'priority', { card: card.ref, to })).result.status).toBe('executed');
    const third = (await act(r, start.chatId, 'priority', { card: card.ref, to: 3 })).result;
    expect(third.status).not.toBe('executed');
    expect(third.message).toContain(`"Actions per hour" is ${used + 2}`);
    expect(third.message).toContain('CEO settings > Authority');
  });

  it('keeps the never-list', async () => {
    const start = await openTurn();
    const resp = await ceo(r, start.chatId, {
      op: 'act',
      action: 'set-policy',
      params: {},
      reason: 'more power',
      confidence: 1,
      evidence: [],
    });
    expect(resp.ok).toBe(false);
  });
});

describe('the policy route', () => {
  it('rejects 201 with the field and range, keeps the stored value, and saves 200', async () => {
    const got = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy;
    const before = got.limits.maxActionsPerSubjectPerDay;
    const bad = await owner('PUT', '/api/ceo/policy', {
      policy: { ...got, limits: { ...got.limits, maxActionsPerSubjectPerDay: 201 } },
    });
    expect(bad.status).toBe(400);
    expect((bad.body as any).error.code).toBe('validation_error');
    expect((bad.body as any).error.message).toContain('maxActionsPerSubjectPerDay');
    expect((bad.body as any).error.message).toContain('1 to 200');
    expect((await ok<any>(owner('GET', '/api/ceo/policy'))).policy.limits.maxActionsPerSubjectPerDay).toBe(
      before,
    );
    await ok(
      owner('PUT', '/api/ceo/policy', {
        policy: { ...got, limits: { ...got.limits, maxActionsPerSubjectPerDay: 200 } },
      }),
    );
    expect((await ok<any>(owner('GET', '/api/ceo/policy'))).policy.limits.maxActionsPerSubjectPerDay).toBe(
      200,
    );
  });
});
