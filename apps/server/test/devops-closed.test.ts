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

const post = <T = any>(url: string, body: unknown = {}, status = 200) =>
  ok<T>(w.t.req('POST', url, { cookie: w.owner.cookie, body }), status);

describe('GWP-183: a request that ends tells its runner to remove its containers', () => {
  it('a cancelled request sends devops.closed with its status', async () => {
    const created = await post('/api/devops/requests', { workstationId: w.workstationId, summary: 'x' }, 201);
    const id = created.request.id as string;
    const from = r.received.length;
    await post(`/api/devops/requests/${id}/cancel`, { source: 'list' });
    const cmd = await r.waitFor(
      'command',
      (f) => f.command === 'devops.closed' && f.payload?.requestId === id,
      5000,
      from,
    );
    expect(cmd.payload).toMatchObject({ requestId: id, attempt: 1, status: 'cancelled' });
  });

  it('a request that is reported done sends devops.closed (done)', async () => {
    const created = await post('/api/devops/requests', { workstationId: w.workstationId, summary: 'y' }, 201);
    const id = created.request.id as string;
    const from = r.received.length;
    await w.t.app.ctx.services.dispatcher.run();
    const start = await r.waitFor('shift.start', (f) => f.kind === 'devops', 5000, from);
    r.accepted(start.shiftId);
    r.started(start.shiftId);
    await until(
      async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'running']))[0],
      3000,
      'shift running',
    );
    // no closed command while the request runs
    expect(r.received.slice(from).some((f: any) => f.command === 'devops.closed')).toBe(false);
    const { reportId } = r.report(start.shiftId, {
      kind: 'outcome',
      outcomeId: 'devops_done',
      note: 'done',
      data: { summary: 'done', commands: [] },
    });
    await r.waitFor('shift.report.result', (f) => f.reportId === reportId);
    const cmd = await r.waitFor(
      'command',
      (f) => f.command === 'devops.closed' && f.payload?.requestId === id,
      5000,
      from,
    );
    expect(cmd.payload).toMatchObject({ requestId: id, status: 'done' });
    r.ended(start.shiftId);
  });
});
