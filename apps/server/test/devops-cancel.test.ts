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

/** The shift the dispatcher starts for this request (other requests of the file may be queued before it). */
async function shiftOf(requestId: string, from: number): Promise<any> {
  await dispatcher().run();
  return r.waitFor('shift.start', (f) => f.devops?.requestId === requestId, 5000, from);
}

describe('a local No on the workstation', () => {
  it('after a local No the request stays cancelled: never dispatched again, even after 10 minutes of clock time', async () => {
    const from = r.received.length;
    const created = await request('inspect the disk');
    const id = created.request.id;
    const start = await shiftOf(id, from);
    r.accepted(start.shiftId);
    await until(async () => (await row(id)).status === 'running', 3000, 'running');
    r.rejected(start.shiftId, 'internal', {
      detail: 'denied on the workstation',
      refusedLocally: true,
      cancelled: true,
      requestId: id,
    });
    await until(async () => (await row(id)).status === 'cancelled', 3000, 'cancelled');
    const attempt = (await row(id)).attempt;

    // time passes and the dispatcher runs again; a request queued after the No is started, the denied one never is
    w.t.clock.advance(10 * 60_000);
    r.heartbeat();
    const afterDeny = r.received.length;
    const sentinel = await request('check memory');
    const sentinelShift = await shiftOf(sentinel.request.id, afterDeny);
    const again = r.received
      .slice(afterDeny)
      .filter((f) => f.type === 'shift.start' && (f as any).devops?.requestId === id);
    expect(again).toEqual([]);

    const rec = await row(id);
    expect(rec?.status).toBe('cancelled');
    expect(rec?.attempt).toBe(attempt);
    expect(rec?.cancel_source).toBe('workstation');

    // end the sentinel's shift too, so the devops lane is free for the tests after this one
    r.accepted(sentinelShift.shiftId);
    await post(`/api/devops/requests/${sentinel.request.id}/cancel`, { source: 'desk' });
    await r.waitFor('shift.stop', (f) => f.shiftId === sentinelShift.shiftId, 5000, afterDeny);
  });
});

describe('a DevOps request held on the workstation', () => {
  it('gives one workstation_hold Desk item for the owner, linked to the request, and no workstation_local_step notice', async () => {
    const from = r.received.length;
    const created = await request('install the toy tools');
    const id = created.request.id;
    const start = await shiftOf(id, from);
    const holdId = `h-${id.slice(0, 8)}`;
    r.send('approvals.held', {
      items: [
        {
          id: holdId,
          kind: 'devops.request',
          summary: 'DevOps: install the toy tools',
          command: `sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner approve ${holdId}`,
          commandHash: 'c'.repeat(64),
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          shiftId: start.shiftId,
        },
      ],
    });
    await until(
      async () => (await q('SELECT 1 FROM workstation_holds WHERE hold_id=$1', [holdId])).length > 0,
      3000,
      'the hold',
    );
    const items = await q(
      `SELECT * FROM desk_items WHERE subkind='workstation_hold' AND status='open' AND data->>'holdId'=$1`,
      [holdId],
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'alert', addressee_user_id: w.owner.id });
    const [hold] = await q('SELECT devops_request_id FROM workstation_holds WHERE hold_id=$1', [holdId]);
    expect((hold as any).devops_request_id).toBe(id);
    // the held request gets its Desk item from the hold, not a second one from the local steps
    expect(await q(`SELECT id FROM desk_items WHERE subkind='workstation_local_step'`)).toHaveLength(0);
    // end the held shift, so the devops lane is free for the tests after this one
    r.send('approvals.held', { items: [] });
    await post(`/api/devops/requests/${id}/cancel`, { source: 'desk' });
    await r.waitFor('shift.stop', (f) => f.shiftId === start.shiftId, 5000, from);
  });
});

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
