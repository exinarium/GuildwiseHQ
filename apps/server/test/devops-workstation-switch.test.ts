import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

// A DevOps request is dispatched the same way with the workstation switch off as before the switch existed, and on the
// switch's backend while it is on.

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
const request = (summary: string) =>
  ok<any>(
    w.t.req('POST', '/api/devops/requests', {
      cookie: w.owner.cookie,
      body: { workstationId: w.workstationId, summary },
    }),
    201,
  );
const finish = async (shiftId: string, requestId: string) => {
  r.accepted(shiftId);
  r.started(shiftId);
  const { reportId } = r.report(shiftId, {
    kind: 'outcome',
    outcomeId: 'devops_done',
    note: 'done',
    data: { summary: 'done', commands: [] },
  });
  await r.waitFor('shift.report.result', (f) => f.reportId === reportId);
  r.ended(shiftId, 'reported');
  await until(
    async () =>
      (await q('SELECT status FROM devops_requests WHERE id=$1', [requestId]))[0]?.status === 'done',
    3000,
    'request done',
  );
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [shiftId, 'ended']))[0],
    3000,
    'shift ended',
  );
};

describe('DevOps dispatch and the workstation switch', () => {
  it('with the switch off, a queued request on the mock runtime gets its DevOps shift', async () => {
    const ws = (await q('SELECT model_override FROM workstations WHERE id=$1', [w.workstationId]))[0];
    expect(ws?.model_override ?? null).toBeNull();
    const req = (await request('deploy local')).request;
    const from = r.received.length;
    await dispatcher().run();
    const start = await r.waitFor('shift.start', (f) => f.kind === 'devops', 5000, from);
    expect(start.agent.runtime).toBe('mock');
    expect(start.agent.workstationOverride).toBeUndefined();
    expect(start.devops?.requestId).toBe(req.id);
    await finish(start.shiftId, req.id);
  });

  it('with the switch on, the request runs on the switch backend and model', async () => {
    await q(
      `UPDATE workstations SET model_override=$2::jsonb, runtimes = runtimes || $3::jsonb WHERE id=$1`,
      [
        w.workstationId,
        JSON.stringify({ backend: 'gateway', model: 'qwen3-coder' }),
        JSON.stringify([
          { id: 'claude-code', version: '2', available: true, capabilities: ['shell', 'edit', 'web'] },
        ]),
      ],
    );
    const req = (await request('deploy local again')).request;
    const from = r.received.length;
    await dispatcher().run();
    const start = await r.waitFor('shift.start', (f) => f.kind === 'devops', 5000, from);
    expect(start.agent).toMatchObject({
      runtime: 'claude-code',
      model: 'gateway:qwen3-coder',
      workstationOverride: { backend: 'gateway', model: 'qwen3-coder' },
    });
    await finish(start.shiftId, req.id);
  });
});
