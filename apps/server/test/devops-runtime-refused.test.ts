import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * A DevOps request the runner refuses for its DevOps runtime (`runtime_role_refused`) is closed as failed with the
 * reason on the request, its thread and the card thread, and is not offered again. Any other rejection is re-queued
 * and offered again as before.
 */
let w: World;
let r: FakeRunner;
let cardId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  cardId = (await w.card({ title: 'Needs a scan' })).id;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  // one request at a time: earlier ones must not take the engineer's slot
  await q(`UPDATE devops_requests SET status='done', shift_id=NULL WHERE status IN ('queued','running')`);
  await q(`UPDATE shifts SET status='ended' WHERE kind='devops' AND status <> 'ended'`);
  w.t.app.ctx.services.dispatcher.cooldown.clear();
});

const WHY =
  "a read-only scan runs outside the runner's safety box, and opencode's own settings cannot hold them: use Claude Code for it";

const dispatcher = () => w.t.app.ctx.services.dispatcher;
const row = async (id: string): Promise<any> =>
  (await q('SELECT * FROM devops_requests WHERE id=$1', [id]))[0];
const offersOf = (requestId: string, from: number) =>
  r.received
    .slice(from)
    .filter((f: any) => f.type === 'shift.start' && f.kind === 'devops' && f.devops?.requestId === requestId);
const runtimeOf = async (shiftId: string) =>
  String((await q('SELECT runtime FROM shifts WHERE id=$1', [shiftId]))[0]?.runtime);

async function request(summary: string, withCard = true): Promise<string> {
  const res = await ok<any>(
    w.t.req('POST', '/api/devops/requests', {
      cookie: w.owner.cookie,
      body: { workstationId: w.workstationId, summary, ...(withCard ? { cardId } : {}) },
    }),
    201,
  );
  return res.request.id as string;
}

async function dispatched(requestId: string): Promise<string> {
  const from = r.received.length;
  await dispatcher().run();
  const start = await r.waitFor(
    'shift.start',
    (f) => f.kind === 'devops' && f.devops?.requestId === requestId,
    5000,
    from,
  );
  return start.shiftId as string;
}

async function reject(shiftId: string, extra: Record<string, unknown>) {
  r.rejected(shiftId, 'internal', extra);
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [shiftId, 'ended']))[0],
    5000,
    'shift ended',
  );
  await w.t.app.ctx.notifier.flush();
}

/** Two more dispatcher passes with the rejection cooldown out of the way (it alone would hide a second offer). */
async function twoPasses() {
  for (let i = 0; i < 2; i++) {
    dispatcher().cooldown.clear();
    w.t.clock.advance(31_000);
    // the fake runner sends no heartbeat while the test clock moves: keep the workstation online
    await q('UPDATE workstations SET last_seen_at=$2 WHERE id=$1', [w.workstationId, w.t.clock.now()]);
    await dispatcher().run();
    await new Promise((res) => setTimeout(res, 200));
  }
}

const eventTypes = async (requestId: string) =>
  (await q(`SELECT type FROM events WHERE stream_id=$1`, [streamId.thread(requestId)])).map((e) =>
    String(e.type),
  );

describe('a DevOps request refused for the runtime', () => {
  it.each([
    ['runtime_role_refused', `runtime_role_refused: ${WHY}`],
    ['the start-failure prefix', `Shift could not start: runtime_role_refused: ${WHY}`],
    ['codex_role_refused', `codex_role_refused: ${WHY}`],
  ])('%s: closed as failed with the reason, on the request and the card thread', async (_name, detail) => {
    const id = await request(`scan the app (${_name})`);
    const shiftId = await dispatched(id);
    const runtime = await runtimeOf(shiftId);
    await reject(shiftId, { detail });

    const rec = await row(id);
    expect(rec.status).toBe('failed');
    expect(rec.context.runtimeRefusal).toEqual({ runtime, what: 'this DevOps request', why: WHY });
    expect(rec.result_summary).toContain(WHY);
    expect(rec.result_summary).toContain(`DevOps on ${runtime} cannot do this DevOps request`);
    const types = await eventTypes(id);
    expect(types).not.toContain('DevOpsRequestRequeued');
    expect(types).toContain('DevOpsRequestCompleted');

    const reqLines = await q(`SELECT body, data FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [
      rec.thread_id,
    ]);
    expect(reqLines.filter((m) => String(m.body).includes(WHY))).toHaveLength(1);
    expect(reqLines.some((m) => /back in the queue/.test(String(m.body)))).toBe(false);
    const cardLines = await q(`SELECT body, data FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [
      cardId,
    ]);
    const line = cardLines.find((m) => String(m.body).includes(WHY) && m.data?.devopsRequestId === id);
    expect(line?.data?.runtimeRefusal).toMatchObject({ runtime, why: WHY });
  });

  it('is not offered again on the next two passes, until Retry', async () => {
    const id = await request('scan the app, then try again');
    const shiftId = await dispatched(id);
    await reject(shiftId, { detail: `runtime_role_refused: ${WHY}` });
    expect((await row(id)).status).toBe('failed');

    const from = r.received.length;
    await twoPasses();
    expect(offersOf(id, from)).toHaveLength(0);
    expect((await row(id)).status).toBe('failed');

    // someone acts: Retry reopens it, clears the stale refusal, and the next pass offers it
    await ok<any>(
      w.t.req('POST', `/api/devops/requests/${id}/retry`, {
        cookie: w.owner.cookie,
        body: { source: 'list' },
      }),
    );
    const retried = await row(id);
    expect(retried.status).toBe('queued');
    expect(retried.context?.runtimeRefusal).toBeUndefined();
    dispatcher().cooldown.clear();
    await dispatched(id);
  });

  it('a request without a card: closed with the reason on its own thread only', async () => {
    const id = await request('scan without a card', false);
    const shiftId = await dispatched(id);
    await reject(shiftId, { detail: `runtime_role_refused: ${WHY}` });
    const rec = await row(id);
    expect(rec.status).toBe('failed');
    expect(rec.context.runtimeRefusal.why).toBe(WHY);
  });
});

describe('other rejections are unchanged', () => {
  it('a normal internal rejection is re-queued and offered again (the harness sees a second offer)', async () => {
    const id = await request('install jq');
    const shiftId = await dispatched(id);
    await reject(shiftId, { detail: 'Shift could not start: spawn ENOENT' });
    const rec = await row(id);
    expect(rec.status).toBe('queued');
    expect(rec.context?.runtimeRefusal).toBeUndefined();
    expect(await eventTypes(id)).toContain('DevOpsRequestRequeued');

    const from = r.received.length;
    await twoPasses();
    expect(offersOf(id, from).length).toBeGreaterThanOrEqual(1);
  });

  it('a detail that only mentions the words is not a runtime refusal', async () => {
    const id = await request('install ripgrep');
    const shiftId = await dispatched(id);
    await reject(shiftId, { detail: 'box failed: see runtime_role_refused: in the log' });
    expect((await row(id)).status).toBe('queued');
  });
});
