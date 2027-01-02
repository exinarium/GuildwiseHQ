import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * The dispatcher and the runner's low-disk hold: a held workstation gets no card claim and the card stays queued; DevOps
 * work on it still dispatches (the runner starts DevOps shifts on a low disk too); the hold lifting triggers dispatch.
 */
const GB = 1024 ** 3;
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
const conn = () => w.t.app.ctx.services.runners.get(w.workstationId);
const diskStatus = (hold: boolean) => {
  r.send('disk.status', {
    level: hold ? 'stop' : 'ok',
    hold,
    path: '/data/.aom-runner',
    freeBytes: (hold ? 3 : 20) * GB,
    totalBytes: 100 * GB,
    measuredAt: new Date().toISOString(),
    warnBytes: 15 * GB,
    stopBytes: 5 * GB,
    warnClearBytes: 17 * GB,
    resumeBytes: 6 * GB,
    limitSource: 'default',
  });
};
const cardStarts = (from: number) =>
  r.received.slice(from).filter((f) => f.type === 'shift.start' && f.kind !== 'devops');

describe('low disk hold in the dispatcher', () => {
  it('holds card claims, lets DevOps through, and dispatches again when the hold lifts', async () => {
    await w.hire('Lowdisk', 'builder', 'junior');
    diskStatus(true);
    await until(async () => conn()?.disk?.hold === true, 3000, 'hold reported');

    // held: the card is not claimed and stays queued
    const card = await w.card();
    const from = r.received.length;
    await dispatcher().run();
    await new Promise((res) => setTimeout(res, 300));
    expect(cardStarts(from)).toHaveLength(0);
    expect((await q('SELECT status FROM cards WHERE id=$1', [card.id]))[0]!.status).toBe('queued');

    // DevOps is not held by the low disk (the owner can ask DevOps to free space; a running shift's request is answered)
    const created = await ok<any>(
      w.t.req('POST', '/api/devops/requests', {
        cookie: w.owner.cookie,
        body: { workstationId: w.workstationId, summary: 'free some space' },
      }),
      201,
    );
    await dispatcher().run();
    await r.waitFor('shift.start', (f) => f.kind === 'devops', 5000, from);
    expect((await q('SELECT status FROM devops_requests WHERE id=$1', [created.request.id]))[0]!.status).toBe(
      'running',
    );
    expect(cardStarts(from)).toHaveLength(0);
    expect((await q('SELECT status FROM cards WHERE id=$1', [card.id]))[0]!.status).toBe('queued');

    // room again: the report triggers a dispatch, and the queued card starts
    const trigger = vi.spyOn(dispatcher(), 'trigger');
    try {
      diskStatus(false);
      await until(async () => trigger.mock.calls.length >= 1, 3000, 'dispatch triggered when the hold lifts');
      // a further ok report (no hold before it) does not trigger again
      diskStatus(false);
      await until(async () => conn()?.disk?.level === 'ok', 3000, 'ok reported');
      await new Promise((res) => setTimeout(res, 200));
      expect(trigger).toHaveBeenCalledTimes(1);
    } finally {
      trigger.mockRestore();
    }
    await dispatcher().run();
    await until(async () => cardStarts(from).length >= 1, 5000, 'card shift after the hold lifts');
    expect((await q('SELECT status FROM cards WHERE id=$1', [card.id]))[0]!.status).not.toBe('queued');
  });
});
