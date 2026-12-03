import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const dispatcher = () => w.t.app.ctx.services.dispatcher;
const post = <T = any>(url: string, body: unknown = {}, status = 200) =>
  ok<T>(w.t.req('POST', url, { cookie: w.owner.cookie, body }), status);
const row = async (id: string): Promise<any> =>
  (await q('SELECT * FROM devops_requests WHERE id=$1', [id]))[0];

async function runningRequest(summary: string) {
  const created = await post('/api/devops/requests', { workstationId: w.workstationId, summary }, 201);
  const from = r.received.length;
  await dispatcher().run();
  const start = await r.waitFor('shift.start', (f) => f.kind === 'devops', 5000, from);
  r.accepted(start.shiftId);
  r.started(start.shiftId);
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'running']))[0],
  );
  return { id: created.request.id as string, start, from };
}

const notNeeded = (shiftId: string, checked: string) =>
  r.report(shiftId, {
    kind: 'outcome',
    outcomeId: 'devops_not_needed',
    note: checked,
    data: { checked, commands: [] },
  });

describe('a DevOps request that is no longer needed', () => {
  it('is closed with what was checked, nothing runs, and Retry asks again', async () => {
    const { id, start, from } = await runningRequest('recreate postgres-test with a larger --shm-size');
    expect(start.devops).toBeDefined();
    expect(start.devops?.recheck).toBeUndefined();
    const { reportId } = notNeeded(start.shiftId, 'postgres-test runs with shm 1g');
    expect((await r.waitFor('shift.report.result', (f) => f.reportId === reportId)).accepted).toBe(true);
    const rec = await row(id);
    expect(rec.status).toBe('cancelled');
    expect(rec.cancel_reason).toBe('no_longer_needed');
    expect(rec.result_summary).toContain('Checked: postgres-test runs with shm 1g');
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [
      rec.thread_id,
    ]);
    expect(msgs.some((m) => String(m.body).includes('Checked: postgres-test runs with shm 1g'))).toBe(true);
    const cmd = await r.waitFor('command', (f) => f.command === 'devops.cancel', 5000, from);
    expect(cmd.payload).toMatchObject({
      requestId: id,
      reason: 'no_longer_needed',
      keepShiftId: start.shiftId,
    });
    // the reporting shift is not stopped by the close
    expect(r.received.slice(from).some((f: any) => f.type === 'shift.stop')).toBe(false);
    r.ended(start.shiftId, 'reported');
    await dispatcher().run();
    expect((await row(id)).status).toBe('cancelled');
    // retry: same request, a new attempt, with the re-check facts
    const f2 = r.received.length;
    const res = await post(`/api/devops/requests/${id}/retry`, { source: 'card' });
    expect(res.request).toMatchObject({ id, status: 'queued', attempt: 2 });
    await dispatcher().run();
    const again = await r.waitFor('shift.start', (f) => f.kind === 'devops', 5000, f2);
    expect(again.devops?.recheck).toMatchObject({ earlierShifts: 1 });
    await post(`/api/devops/requests/${id}/cancel`, { source: 'card' });
  });

  it('is refused for a hygiene request: it stays running', async () => {
    const { id, start } = await runningRequest('some request');
    await q(`UPDATE devops_requests SET origin='conflict' WHERE id=$1`, [id]);
    const { reportId } = notNeeded(start.shiftId, 'nothing to do');
    const res = await r.waitFor('shift.report.result', (f) => f.reportId === reportId);
    expect(res.accepted).toBe(false);
    expect(res.error).toContain('cannot be closed as no longer needed');
    expect((await row(id)).status).toBe('running');
  });
});
