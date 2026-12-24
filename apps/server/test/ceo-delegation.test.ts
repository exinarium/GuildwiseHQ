import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { delegationsBriefSection } from '../src/ceo/brief.ts';
import { showDecision } from '../src/ceo/decision-memory.ts';
import { delegationSweep } from '../src/ceo/delegation.ts';
import { updateTask } from '../src/ceo/tasks.ts';
import { orgScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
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
    expect(res.error).toBeUndefined();
    expect(res.result.status).toBe('executed');
    expect(res.result.message).toMatch(/^→ I do it myself: the board shows the cause already/);
    const d = (await q('SELECT * FROM ceo_delegations WHERE task_id=$1', [taskId]))[0]!;
    expect(d).toMatchObject({ attempt: 1, route: 'self', status: 'done', cause: 'self' });
    expect(d.result).toMatch(/nightly build/);
    const mem = await q(
      `SELECT id FROM ceo_memories WHERE kind='decision' AND class='delegation' AND source_ref=$1`,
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

const until = async <T>(fn: () => Promise<T | undefined>, what: string): Promise<T> => {
  for (let i = 0; i < 40; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`timed out: ${what}`);
};
const newTask = async (title: string) =>
  (
    await ok<any>(
      w.t.req('POST', '/api/ceo/tasks', { cookie: w.owner.cookie, body: { title, request: title } }),
      201,
    )
  ).id as string;
const projectKey = async () =>
  String((await q('SELECT key FROM projects WHERE id=$1', [w.projectId]))[0]!.key);
const delegation = async (id: string) =>
  (await q('SELECT * FROM ceo_delegations WHERE id=$1', [id]))[0] as any;
const endRequest = (requestId: string, payload: Record<string, unknown>) =>
  w.t.app.ctx.store.append([
    {
      streamId: streamId.thread(requestId),
      event: { type: 'DevOpsRequestCompleted', payload: { requestId, ...payload } } as never,
      actor: SYSTEM_ACTOR,
      scope: orgScope(w.owner.id),
    },
  ]);
/** The CEO's own per-subject daily cap is not what these tests are about: age the earlier actions. */
const delegateDevops = async (task: string, text: string) => {
  await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
  const res = await ceo(r, shift, {
    op: 'delegate',
    task,
    route: 'devops',
    why: 'the test site is an environment matter',
    params: { text, project: await projectKey() },
    ...base,
  });
  expect(res.result?.status, JSON.stringify(res)).toBe('executed');
  return res.result as { delegationId: string; message: string };
};

describe('a DevOps route', () => {
  it('names who does it, watches the request and ends with its result, with no owner question', async () => {
    const task = await newTask('The test site is slow (devops)');
    const res = await delegateDevops(task, 'The test site is slow: find the cause and fix it.');
    expect(res.message).toMatch(/^→ DevOps/);
    const d = await delegation(res.delegationId);
    expect(d).toMatchObject({ route: 'devops', status: 'active', target_kind: 'devops', attempt: 1 });
    expect(d.deadline_at).not.toBeNull();
    const t = (await q('SELECT watch FROM ceo_tasks WHERE id=$1', [task]))[0] as any;
    expect(t.watch).toContainEqual({ kind: 'devops', id: d.target_id });
    // The one-line route is posted in the thread as Ada's message.
    const lines = await q(
      `SELECT body, data FROM thread_messages WHERE data->'delegation'->>'id'=$1 ORDER BY created_at`,
      [d.id],
    );
    if (lines.length) expect(String(lines[0]!.body)).toMatch(/^→ DevOps/);

    await endRequest(d.target_id, { status: 'done', summary: 'restarted the db container' });
    const ended = await until(async () => {
      const x = await delegation(d.id);
      return x.status === 'done' ? x : undefined;
    }, 'delegation done');
    expect(ended).toMatchObject({ cause: 'event', result_untrusted: true });
    expect(ended.result).toMatch(/restarted the db/);
    // The plain follow-up asks Ada to report; no failure wake and no owner contact.
    await until(
      async () =>
        (await q(`SELECT 1 FROM ceo_wakes WHERE reason='task_follow_up' AND subject_id=$1`, [task]))[0],
      'follow-up wake',
    );
    expect(
      await q(`SELECT 1 FROM ceo_wakes WHERE reason='delegation_failed' AND subject_id=$1`, [task]),
    ).toHaveLength(0);
    expect(
      await q(`SELECT 1 FROM desk_items WHERE kind='question' AND data->>'taskId'=$1`, [task]),
    ).toHaveLength(0);
  });

  it('a failed request wakes Ada once to pick another route (no plain follow-up)', async () => {
    const task = await newTask('The test site is slow (fails)');
    const res = await delegateDevops(task, 'The test site is slow: find the cause and fix it.');
    const d = await delegation(res.delegationId);
    await endRequest(d.target_id, { status: 'failed', summary: 'host looks fine' });
    const wake = await until(
      async () =>
        (
          await q(`SELECT * FROM ceo_wakes WHERE reason='delegation_failed' AND subject_id=$1`, [task])
        )[0] as any,
      'delegation_failed wake',
    );
    expect(wake).toMatchObject({ urgency: 'urgent', untrusted: true });
    expect(wake.detail.tried).toEqual([expect.objectContaining({ route: 'devops', status: 'failed' })]);
    expect((await delegation(d.id)).status).toBe('failed');
    expect(
      await q(`SELECT 1 FROM ceo_wakes WHERE reason='task_follow_up' AND subject_id=$1`, [task]),
    ).toHaveLength(0);

    // Ada re-routes from the wake: attempt 2, a re-route line naming what failed.
    const next = await ceo(r, shift, {
      op: 'delegate',
      task,
      route: 'self',
      why: 'the host is fine, I check the board',
      params: { result: 'the nightly build loaded the site' },
      ...base,
    });
    expect(next.result.status).toBe('executed');
    expect(next.result.message).toMatch(/^↻/);
    expect(next.result.attempt).toBe(2);
  });

  it('the deadline sweep ends an overdue route timed_out; a request awaiting approval waits for the owner', async () => {
    const task = await newTask('The test site is slow (deadline)');
    const a = await delegation(
      (await delegateDevops(task, 'The test site is slow: check the containers.')).delegationId,
    );
    const task2 = await newTask('The test site is slow (approval)');
    const b = await delegation(
      (await delegateDevops(task2, 'The test site is slow: check the host load.')).delegationId,
    );
    await q(`UPDATE ceo_delegations SET deadline_at = now() - interval '1 hour' WHERE id = ANY($1)`, [
      [a.id, b.id],
    ]);
    await q(`UPDATE devops_requests SET status='needs_approval' WHERE id=$1`, [b.target_id]);
    const ceoId = String(
      (await q('SELECT agent_id FROM ceo_settings WHERE org_id=$1', [w.owner.id]))[0]!.agent_id,
    );
    const ended = await delegationSweep(w.t.app.ctx, w.owner.id, ceoId, new Date());
    expect(ended.map((e) => String(e.delegation.id))).toEqual([a.id]);
    expect(await delegation(a.id)).toMatchObject({ status: 'timed_out', cause: 'deadline' });
    expect(await delegation(b.id)).toMatchObject({ status: 'waiting_owner', cause: 'policy' });
  });
});

describe('a card route', () => {
  it('asks the BA for a card and watches it', async () => {
    const task = await newTask('CSV export for reports');
    await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
    const res = await ceo(r, shift, {
      op: 'delegate',
      task,
      route: 'card',
      why: 'new product work goes through the BA',
      params: { project: await projectKey(), text: 'Add a CSV export to the reports page.' },
      ...base,
    });
    expect(res.result?.status, JSON.stringify(res)).toBe('executed');
    const d = await delegation(res.result.delegationId);
    expect(d).toMatchObject({ route: 'card', who: 'the BA', status: 'active', target_kind: 'card' });
    expect(await q('SELECT 1 FROM cards WHERE id=$1', [d.target_id])).toHaveLength(1);
  });
});

describe('following and closing a delegated request', () => {
  it('show decision lists the routes tried; done posts Ada’s note in the chat', async () => {
    const task = await newTask('The test site is slow (closing)');
    const res = await delegateDevops(task, 'The test site is slow: find the cause and fix it.');
    const text = await showDecision(w.t.app.ctx, w.owner.id, task);
    expect(text).toMatch(/routes tried for this request:\n1\. devops .* active: DevOps/);

    const ceoId = String(
      (await q('SELECT agent_id FROM ceo_settings WHERE org_id=$1', [w.owner.id]))[0]!.agent_id,
    );
    // Any existing thread stands in for the owner's chat here.
    const d = await delegation(res.delegationId);
    const thread = String(
      (await q('SELECT thread_id FROM devops_requests WHERE id=$1', [d.target_id]))[0]!.thread_id,
    );
    const before = (await q('SELECT 1 FROM thread_messages WHERE thread_id=$1', [thread])).length;
    await q('UPDATE ceo_tasks SET thread_id=$2 WHERE id=$1', [task, thread]);
    await updateTask(
      w.t.app.ctx,
      w.owner.id,
      task,
      { status: 'done', note: 'DevOps restarted the database; the site is fast again.' },
      'ceo',
      { kind: 'agent', id: ceoId },
    );
    const posted = await q(
      `SELECT body, data FROM thread_messages WHERE thread_id=$1 AND data->'delegation'->>'final'='true'`,
      [thread],
    );
    expect((await q('SELECT 1 FROM thread_messages WHERE thread_id=$1', [thread])).length).toBe(before + 1);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toMatch(/site is fast again/);
    expect((posted[0]!.data as any).delegation).toMatchObject({
      id: res.delegationId,
      status: 'done',
      final: true,
    });
  });

  it('the wake brief lists the attempts, the suggestions and fences the outside result', () => {
    const t = randomUUID();
    const text = delegationsBriefSection(
      [
        {
          task_id: t,
          attempt: 1,
          route: 'devops',
          who: 'DevOps on devbox',
          status: 'failed',
          cause: 'event',
          result: 'host looks fine',
        },
      ],
      [
        {
          reason: 'delegation_failed',
          subject_id: t,
          detail: { suggestions: [{ route: 'consult', why: 'an architect' }] },
        },
      ],
    );
    expect(text).toContain('## Requests you are following');
    expect(text).toContain('1. devops (DevOps on devbox): failed (event)');
    expect(text).toContain('next route suggestions: consult (an architect)');
    expect(text).toMatch(/not checked, not the owner[\s\S]*host looks fine/);
    expect(delegationsBriefSection([], [])).toBeNull();
  });
});

describe('a consult route', () => {
  it('a consultation that cannot be opened starts nothing and spends no attempt', async () => {
    const task = await newTask('What would changing the brief builder affect?');
    const res = await ceo(r, shift, {
      op: 'delegate',
      task,
      route: 'consult',
      why: 'an architect knows the impact',
      params: { agent: ['Nobody Here'], question: 'What would changing the brief builder affect?' },
      ...base,
    });
    expect(res.result.status).toBe('refused');
    expect(await q('SELECT 1 FROM ceo_delegations WHERE task_id=$1', [task])).toHaveLength(0);
  });
});
