import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appoint, ceo, graduate, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let shift: string;
let taskId: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w);
  await graduate(w);
  await wakeNow(w);
  shift = (await startCeoShift(w, r)).shiftId;
  taskId = (
    await ok<any>(
      w.t.req('POST', '/api/ceo/tasks', {
        cookie: w.owner.cookie,
        body: { title: 'The test site is slow', request: 'the test site is slow, sort it out' },
      }),
      201,
    )
  ).id;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const base = { reason: 'the owner asked for it', confidence: 0.9 };

describe('aom ceo delegate', () => {
  it('a wake cannot open a new request: only the owner chat does', async () => {
    const res = await ceo(r, shift, {
      op: 'delegate',
      title: 'x',
      route: 'self',
      why: 'mine to answer',
      params: { result: 'ok' },
      ...base,
    });
    expect(res.result.status).toBe('refused');
    expect(await q('SELECT 1 FROM ceo_delegations')).toHaveLength(0);
  });

  it('an owner question for a matter that is not the owner’s is refused', async () => {
    const res = await ceo(r, shift, {
      op: 'delegate',
      task: taskId,
      route: 'owner',
      why: 'ask the owner',
      params: { matter: { kind: 'approval', key: 'card.priority' }, question: 'Which priority?' },
      ...base,
    });
    expect(res.result.status).toBe('refused');
    expect(res.result.message).toMatch(/not reserved/);
  });

  it('a repair route accepts only the board’s mechanical fixes', async () => {
    const res = await ceo(r, shift, {
      op: 'delegate',
      task: taskId,
      route: 'repair',
      why: 'hire someone faster',
      params: { action: 'hire', params: {} },
      ...base,
    });
    expect(res.result.status).toBe('refused');
    expect(await q('SELECT 1 FROM ceo_delegations')).toHaveLength(0);
  });

  it('a self route records the route, its end, the decision and the task state', async () => {
    const res = await ceo(r, shift, {
      op: 'delegate',
      task: taskId,
      route: 'self',
      why: 'the board shows the cause already',
      params: { result: 'The site was slow during the nightly build; it is fine now.' },
      ...base,
    });
    expect(res.error ?? res.result?.message).toBeUndefined();
    expect(res.result.status).toBe('executed');
    expect(res.result.message).toMatch(/^→ I do it myself: the board shows the cause already/);
    const d = (await q('SELECT * FROM ceo_delegations WHERE task_id=$1', [taskId]))[0]!;
    expect(d).toMatchObject({ attempt: 1, route: 'self', status: 'done', cause: 'self' });
    expect(d.result).toMatch(/nightly build/);
    const mem = await q(
      `SELECT text FROM ceo_memories WHERE kind='decision' AND cls='delegation' AND source_ref=$1`,
      [`delegation:${d.id}`],
    );
    expect(mem).toHaveLength(1);
    expect((await q('SELECT status FROM ceo_tasks WHERE id=$1', [taskId]))[0]!.status).toBe('in_progress');
  });

  it('re-routes are bounded by maxReroutesPerTask (default 2)', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await ceo(r, shift, {
        op: 'delegate',
        task: taskId,
        route: 'self',
        why: `another look ${i}`,
        params: { result: 'still checking' },
        ...base,
      });
      expect(res.result.status).toBe('executed');
    }
    const last = await ceo(r, shift, {
      op: 'delegate',
      task: taskId,
      route: 'self',
      why: 'one more time',
      params: { result: 'again' },
      ...base,
    });
    expect(last.result.status).toBe('refused');
    expect(last.result.message).toMatch(/Re-routes per request/);
    expect(await q('SELECT attempt FROM ceo_delegations WHERE task_id=$1', [taskId])).toHaveLength(3);
  });
});
