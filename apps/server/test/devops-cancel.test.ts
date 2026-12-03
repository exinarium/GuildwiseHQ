import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniqueEmail } from './helpers/app.ts';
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
const request = (summary: string) =>
  post('/api/devops/requests', { workstationId: w.workstationId, summary }, 201);
const row = async (id: string): Promise<any> =>
  (await q('SELECT * FROM devops_requests WHERE id=$1', [id]))[0];

async function nextDevopsShift(from: number): Promise<any> {
  await dispatcher().run();
  return r.waitFor('shift.start', (f) => f.kind === 'devops', 5000, from);
}

describe('cancel a DevOps request', () => {
  it('cancels a queued request: audit columns, thread message, runner command, second cancel is a no-op', async () => {
    const created = await request('install jq');
    const id = created.request.id;
    expect(created.request.actions).toEqual({ cancel: true, retry: false, retryBlocked: null });
    const from = r.received.length;
    const res = await post(`/api/devops/requests/${id}/cancel`, { source: 'list' });
    expect(res.changed).toBe(true);
    expect(res.request.status).toBe('cancelled');
    expect(res.request.cancelled).toMatchObject({ source: 'list' });
    expect(res.request.actions).toEqual({ cancel: false, retry: true, retryBlocked: null });
    const rec = await row(id);
    expect(rec.status).toBe('cancelled');
    expect(rec.cancelled_by_name).toBeTruthy();
    expect(rec.cancelled_at).toBeTruthy();
    const cmd = await r.waitFor('command', (f) => f.command === 'devops.cancel', 5000, from);
    expect(cmd.payload).toMatchObject({ requestId: id, attempt: 1 });
    const msgs = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND kind='system'`, [
      rec.thread_id,
    ]);
    expect(msgs.some((m) => String(m.body).startsWith('Cancelled by '))).toBe(true);
    // idempotent: the second cancel is a clear no-op, not an error
    const again = await post(`/api/devops/requests/${id}/cancel`, { source: 'card' });
    expect(again.changed).toBe(false);
    expect(again.message).toContain('already cancelled');
    // a cancelled request is never dispatched
    await dispatcher().run();
    expect((await row(id)).status).toBe('cancelled');
  });

  it('refuses people without the right: a member gets 403, a stranger 404', async () => {
    const created = await request('install ripgrep');
    const id = created.request.id;
    const orgId = (await row(id)).org_id;
    const stranger = await w.t.userSession(uniqueEmail('stranger'));
    for (const path of ['cancel', 'retry'])
      expect(
        (
          await w.t.req('POST', `/api/devops/requests/${id}/${path}`, {
            cookie: stranger.cookie,
            body: { source: 'card' },
          })
        ).status,
      ).toBe(404);
    const member = await w.t.userSession(uniqueEmail('member'));
    await q(
      `INSERT INTO org_members (org_id, user_id, role, status, joined_at) VALUES ($1, $2, 'member', 'active', now())`,
      [orgId, member.id],
    );
    for (const path of ['cancel', 'retry'])
      expect(
        (
          await w.t.req('POST', `/api/devops/requests/${id}/${path}`, {
            cookie: member.cookie,
            body: { source: 'card' },
          })
        ).status,
      ).toBe(403);
    expect((await row(id)).status).toBe('queued');
    await post(`/api/devops/requests/${id}/cancel`, { source: 'card' });
  });

  it('a running (held) request: its shift ends at once and the runner is told to stop it', async () => {
    const from = r.received.length;
    const created = await request('recreate the postgres container');
    const id = created.request.id;
    const start = await nextDevopsShift(from);
    r.accepted(start.shiftId);
    await until(async () => (await row(id)).status === 'running', 3000, 'running');
    const res = await post(`/api/devops/requests/${id}/cancel`, { source: 'desk' });
    expect(res.request.status).toBe('cancelled');
    await r.waitFor('shift.stop', (f) => f.shiftId === start.shiftId, 5000, from);
    const shift: any = (await q('SELECT status FROM shifts WHERE id=$1', [start.shiftId]))[0];
    expect(shift.status).toBe('ended');
    await dispatcher().run();
    expect((await row(id)).status).toBe('cancelled');
  });
});

describe('retry a DevOps request', () => {
  it('reopens the same request as the next attempt; only failed or cancelled ones; nothing approved', async () => {
    const created = await request('install chromium');
    const id = created.request.id;
    const notYet = await w.t.req('POST', `/api/devops/requests/${id}/retry`, {
      cookie: w.owner.cookie,
      body: { source: 'card' },
    });
    expect(notYet.status).toBe(409);
    await post(`/api/devops/requests/${id}/cancel`, { source: 'card' });
    const from = r.received.length;
    const res = await post(`/api/devops/requests/${id}/retry`, { source: 'card' });
    expect(res.request).toMatchObject({ id, status: 'queued', attempt: 2, approval: null, cancelled: null });
    const start = await nextDevopsShift(from);
    expect(start.devops.requestId).toBe(id);
    expect(start.devops.attempt).toBe(2);
    const thread = await q(`SELECT body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at`, [
      (await row(id)).thread_id,
    ]);
    expect(thread.some((m) => String(m.body).includes('Retried by'))).toBe(true);
    await post(`/api/devops/requests/${id}/cancel`, { source: 'card' });
  });
});

describe('a cancelled request waiting in a grouped hold', () => {
  it('the runner is told again to drop it, and the Desk item of the group names it', async () => {
    const created = await request('recreate the postgres-test container');
    const id = created.request.id;
    await post(`/api/devops/requests/${id}/cancel`, { source: 'approvals' });
    const from = r.received.length;
    const gid = `g-${id.slice(0, 8)}`;
    r.send('approvals.held', {
      items: [
        {
          id: gid,
          kind: 'group',
          summary: 'Set up App: install Chromium, run DevOps outside the box',
          commandHash: 'b'.repeat(64),
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          group: {
            members: [
              { id: `e-${id.slice(0, 8)}`, kind: 'env.ensure', summary: 'prepare the environment' },
              { id: `s-${id.slice(0, 8)}`, kind: 'devops.task', summary: 'DevOps task', requestId: id },
            ],
            actions: ['install Chromium', 'DevOps task'],
            ranWithout: [],
            shiftIds: [],
          },
        },
      ],
    });
    const cmd = await r.waitFor(
      'command',
      (f) => f.command === 'devops.cancel' && f.payload?.requestId === id,
      5000,
      from,
    );
    expect(cmd.payload).toMatchObject({ requestId: id, attempt: 1 });
    await until(
      async () => (await q(`SELECT 1 FROM desk_items WHERE data->>'holdId'=$1`, [gid])).length > 0,
      3000,
      'the hold Desk item',
    );
    const [item] = await q(`SELECT data FROM desk_items WHERE data->>'holdId'=$1`, [gid]);
    expect((item as any).data.devopsRequestIds).toEqual([id]);
    const [hold] = await q('SELECT devops_request_id FROM workstation_holds WHERE hold_id=$1', [gid]);
    expect((hold as any).devops_request_id).toBe(id);
    // the Desk sends the list to the browser (it offers Cancel for each request in the group)
    const desk = await ok<any>(w.t.req('GET', '/api/desk?status=open', { cookie: w.owner.cookie }));
    const dto = (desk.items ?? desk).find((x: any) => x.hold?.holdId === gid);
    expect(dto?.data?.devopsRequestIds).toEqual([id]);
    expect(dto?.hold?.devopsRequestId).toBe(id);
    r.send('approvals.held', { items: [] });
  });
});

describe('the terminal deny', () => {
  it('shift.rejected {refusedLocally, cancelled} gives the same state as a web cancel', async () => {
    const from = r.received.length;
    const created = await request('inspect the container');
    const id = created.request.id;
    const start = await nextDevopsShift(from);
    r.accepted(start.shiftId);
    await until(async () => (await row(id)).status === 'running', 3000, 'running');
    r.rejected(start.shiftId, 'internal', {
      detail: 'denied on the workstation',
      refusedLocally: true,
      cancelled: true,
      requestId: id,
    });
    await until(async () => (await row(id)).status === 'cancelled', 3000, 'cancelled');
    const rec = await row(id);
    expect(rec?.cancel_source).toBe('workstation');
    expect(rec?.cancelled_by_name).toBeTruthy();
    expect(((await q('SELECT status FROM shifts WHERE id=$1', [start.shiftId]))[0] as any).status).toBe(
      'ended',
    );
  });
});
