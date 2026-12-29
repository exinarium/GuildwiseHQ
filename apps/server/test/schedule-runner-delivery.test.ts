import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyDeliverySendResult,
  attemptDelivery,
  RUNNER_DISPATCH_MS,
} from '../src/commands/schedule-delivery.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * An automation's output sent through a computer (WhatsApp here): the run history says what went wrong when the
 * computer did not answer, is no longer available, or answered something the server cannot read.
 */
let w: World;
const ctx = () => w.t.app.ctx;
const INSTANCE = '106540352242922';
const owner = (method: string, url: string, body?: unknown, expected = 200) =>
  ok<any>(
    w.t.req(method, url, { cookie: w.owner.cookie, ...(body !== undefined ? { body } : {}) }),
    expected,
  );
const runOf = async (id: string) => (await q('SELECT * FROM schedule_runs WHERE id=$1', [id]))[0] as any;
const testRun = async (scheduleId: string) =>
  (
    await q(
      `SELECT * FROM schedule_runs WHERE schedule_id=$1 AND trigger='test' ORDER BY started_at DESC, id`,
      [scheduleId],
    )
  )[0] as any;
const commandOf = async (runId: string) =>
  (
    await q(`SELECT * FROM runner_commands WHERE type='delivery.send' AND payload->>'runId'=$1`, [runId])
  )[0] as any;
const until = async <T>(what: string, get: () => Promise<T>, done: (v: T) => boolean): Promise<T> => {
  for (let i = 0; i < 100; i++) {
    const v = await get();
    if (done(v)) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
};

let scheduleId: string;
let wsName: string;

beforeAll(async () => {
  w = await createWorld();
  // the computer reports a connected WhatsApp number (its token stays on the computer)
  await q(
    `INSERT INTO workstation_integrations (workstation_id, kind, instance, status, checked_at)
     VALUES ($1,'whatsapp',$2,$3::jsonb,now())`,
    [w.workstationId, INSTANCE, JSON.stringify({ kind: 'whatsapp', instance: INSTANCE, state: 'connected' })],
  );
  const s = await owner(
    'POST',
    '/api/schedules',
    {
      name: 'Result to WhatsApp',
      trigger: { kind: 'manual' },
      action: {
        kind: 'create_card',
        projectId: w.projectId,
        template: { title: 'Daily plan', fields: {} },
        deliverOutput: {
          destinations: [
            { kind: 'whatsapp', workstationId: w.workstationId, instance: INSTANCE, to: ['+27821234567'] },
          ],
        },
      },
    },
    201,
  );
  scheduleId = s.id;
  wsName = ((await q('SELECT name FROM workstations WHERE id=$1', [w.workstationId]))[0] as any).name;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

/** Starts Send test; returns its pending run once the try was handed to the computer, and the request. */
const startTest = async () => {
  const before = (await testRun(scheduleId))?.id as string | undefined;
  const request = owner('POST', `/api/schedules/${scheduleId}/test`);
  const run = await until(
    'the test run to be handed to the computer',
    async () => {
      const r = await testRun(scheduleId);
      return r && r.id !== before && (await commandOf(r.id)) ? r : null;
    },
    (r) => r !== null,
  );
  return { run, request };
};

describe('run history of a delivery through a computer', () => {
  it('a computer that did not answer by the deadline: the run says "computer"; the command keeps "no answer"', async () => {
    const { run, request } = await startTest();
    const cmd = await commandOf(run.id);
    ctx().clock.advance(RUNNER_DISPATCH_MS + 60_000);
    await attemptDelivery(ctx(), run.id);
    await request;
    const r = await runOf(run.id);
    expect(r).toMatchObject({ status: 'failed', attempts: 1 });
    expect(r.error).toBe(`the computer ${wsName} did not answer (offline?)`);
    expect(r.error).not.toContain('workstation');
    // stored values stay as they were
    expect(r.delivery).toMatchObject({ kind: 'runner', channel: 'whatsapp', destination: 0 });
    const after = (await q('SELECT status, last_error FROM runner_commands WHERE id=$1', [cmd.id]))[0] as any;
    expect(after).toMatchObject({ status: 'failed', last_error: 'no answer' });
  });

  it('a computer that answered something the server cannot read: the run says "computer"', async () => {
    const { run, request } = await startTest();
    await applyDeliverySendResult(
      ctx(),
      { runId: run.id, attempt: 1, test: true },
      true,
      { bogus: true },
      undefined,
    );
    await request;
    const r = await runOf(run.id);
    expect(r).toMatchObject({ status: 'failed', attempts: 1 });
    expect(r.error).toBe('the computer answered something unexpected');
    expect(r.error).not.toContain('workstation');
    expect(r.delivery).toMatchObject({ kind: 'runner', channel: 'whatsapp', destination: 0 });
  });

  it('a computer that is no longer available: the run says "computer" and nothing is handed out', async () => {
    await q(`UPDATE workstations SET status='unlinked' WHERE id=$1`, [w.workstationId]);
    let res: any;
    try {
      res = await owner('POST', `/api/schedules/${scheduleId}/test`);
    } finally {
      await q(`UPDATE workstations SET status='active' WHERE id=$1`, [w.workstationId]);
    }
    expect(res.results[0]).toMatchObject({
      ok: false,
      error: 'the computer for this destination is not available: choose another one',
    });
    const r = await runOf(res.results[0].runId);
    expect(r).toMatchObject({ status: 'failed', attempts: 1 });
    expect(r.error).toBe('the computer for this destination is not available: choose another one');
    expect(r.error).not.toContain('workstation');
    expect(r.delivery).toMatchObject({ kind: 'runner', channel: 'whatsapp', destination: 0 });
    expect(await commandOf(r.id)).toBeUndefined();
  });
});
