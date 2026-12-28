import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  expireWorkstationHolds,
  holdsForCommands,
  maySeeComputerHolds,
  syncWorkstationHolds,
  waitComputer,
} from '../src/commands/workstation-holds.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

/**
 * A24: a hold on a workstation becomes one row and one Desk item for its owner, closes with the runner's report, stays
 * open while the workstation is offline, is counted (nav, workstation, card), is pushed once, is listed in the daily
 * report after an hour, and can only be refused (never approved) from the web.
 */
const CLI = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';
const VAPID = {
  AOM_VAPID_PUBLIC_KEY: 'BPublicKeyForTests',
  AOM_VAPID_PRIVATE_KEY: 'privateKeyForTests',
  AOM_VAPID_SUBJECT: 'mailto:ops@example.com',
  AOM_PUSH_OFFLINE_GRACE_SECONDS: '0',
};

let w: World;
const ctx = () => w.t.app.ctx;
const ws = () => ({ id: w.workstationId, userId: w.owner.id });
const item = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  kind: 'devops.task',
  summary: 'Install the toolchain',
  commandHash: 'a'.repeat(64),
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  command: `${CLI} approve ${id}`,
  ...over,
});
const deskItems = (status = 'open') =>
  q(`SELECT * FROM desk_items WHERE subkind='workstation_hold' AND status=$1 ORDER BY created_at`, [status]);
const openRows = () => q(`SELECT * FROM workstation_holds WHERE closed_at IS NULL ORDER BY held_at, id`);

beforeAll(async () => {
  w = await createWorld({ env: VAPID });
  const sub = {
    endpoint: `https://push.example.com/send/${randomUUID()}`,
    keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
  };
  await ok(w.t.req('POST', '/api/push/subscriptions', { cookie: w.owner.cookie, body: sub }), 201);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201 });
  await q('DELETE FROM push_deliveries');
  await q('DELETE FROM push_prefs');
  await syncWorkstationHolds(ctx(), ws(), []);
  await q(`DELETE FROM workstation_holds`);
});

describe('the Desk item of a hold', () => {
  it('a new hold gets one row and one pinned, non-blocking item addressed to the owner, with no card or project', async () => {
    await syncWorkstationHolds(ctx(), ws(), [item('hold000001')]);
    const rows = await openRows();
    expect(rows).toHaveLength(1);
    const items = await deskItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'alert',
      pinned: true,
      blocking: false,
      addressee_user_id: w.owner.id,
      card_id: null,
      project_id: null,
    });
    expect(rows[0]?.desk_item_id).toBe(items[0]?.id);
    expect(await q(`SELECT 1 FROM card_blockers WHERE desk_item_id=$1`, [items[0]?.id])).toHaveLength(0);
  });

  it('the same hold reported again, or with a changed summary, updates the row and creates no second item', async () => {
    await syncWorkstationHolds(ctx(), ws(), [item('hold000002')]);
    const first = (await deskItems())[0];
    await syncWorkstationHolds(ctx(), ws(), [item('hold000002')]);
    await syncWorkstationHolds(ctx(), ws(), [
      item('hold000002', { summary: 'Install the toolchain and docker' }),
    ]);
    expect(await openRows()).toHaveLength(1);
    expect((await openRows())[0]?.summary).toBe('Install the toolchain and docker');
    const items = await deskItems();
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe(first?.id);
  });

  it('two reports fired back to back never leave two open holds or items', async () => {
    await Promise.all([
      syncWorkstationHolds(ctx(), ws(), [item('hold000003')]),
      syncWorkstationHolds(ctx(), ws(), [item('hold000003')]),
    ]);
    expect(await openRows()).toHaveLength(1);
    expect(await deskItems()).toHaveLength(1);
  });

  it('a hold that is no longer reported closes with its Desk item; one refused from the Desk says so', async () => {
    await syncWorkstationHolds(ctx(), ws(), [item('hold000004'), item('hold000005')]);
    await q(`UPDATE workstation_holds SET deny_requested_at=now() WHERE hold_id='hold000005'`);
    await syncWorkstationHolds(ctx(), ws(), []);
    expect(await openRows()).toHaveLength(0);
    expect(await deskItems()).toHaveLength(0);
    const closed = await q(`SELECT hold_id, close_reason FROM workstation_holds ORDER BY hold_id`);
    expect(closed.map((r) => r.close_reason)).toEqual(['gone', 'denied_from_desk']);
    expect(
      await q(
        `SELECT 1 FROM desk_items d JOIN workstation_holds h ON h.desk_item_id = d.id
          WHERE d.status <> 'open' AND h.hold_id IN ('hold000004','hold000005')`,
      ),
    ).toHaveLength(2);
  });

  it('a disconnect leaves the hold open and marks it offline; the same report after the reconnect keeps the item', async () => {
    const runner = await w.connectRunner();
    runner.send('approvals.held', { items: [item('hold000006')] });
    await until(async () => (await openRows()).length === 1, 3000, 'the hold');
    const itemId = (await deskItems())[0]?.id;
    let desk = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
    expect(desk.items.find((i: any) => i.id === itemId).hold.online).toBe(true);
    runner.close();
    await until(async () => !ctx().services.runners.isOnline(w.workstationId), 3000, 'offline');
    expect(await openRows()).toHaveLength(1);
    desk = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
    expect(desk.items.find((i: any) => i.id === itemId).hold).toMatchObject({ online: false, open: true });
    expect(desk.counts.workstationHolds).toBe(1);
    const again = await w.connectRunner();
    again.send('approvals.held', { items: [item('hold000006')] });
    await until(
      async () => (ctx().services.runners.get(w.workstationId)?.heldItems?.length ?? 0) === 1,
      3000,
      'seen',
    );
    await ctx().services.runners.get(w.workstationId)?.heldSync;
    expect(await deskItems()).toHaveLength(1);
    expect((await deskItems())[0]?.id).toBe(itemId);
    again.close();
  });
});

describe('a grouped hold on the Desk', () => {
  it('GET /api/desk lists every step its one yes runs and what ran without one; a plain hold has neither', async () => {
    const actions = ['install Chromium', 'run DevOps outside the box'];
    const ranWithout = ['clone the repository'];
    await syncWorkstationHolds(ctx(), ws(), [
      item('grp0000001', {
        kind: 'group',
        summary: 'Set up the project',
        group: {
          members: [
            { id: 'm1', kind: 'devops.task', summary: 'install Chromium' },
            { id: 'm2', kind: 'devops.task', summary: 'run DevOps outside the box' },
          ],
          actions,
          ranWithout,
          shiftIds: [],
        },
      }),
      item('hold000002'),
    ]);
    const desk = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
    const holds = desk.items.filter((i: any) => i.subkind === 'workstation_hold');
    expect(holds).toHaveLength(2);
    const grouped = holds.find((i: any) => i.data?.key?.endsWith(':grp0000001'));
    expect(grouped.data.actions).toEqual(actions);
    expect(grouped.data.ranWithout).toEqual(ranWithout);
    const plain = holds.find((i: any) => i.data?.key?.endsWith(':hold000002'));
    expect(plain.data).toMatchObject({ workstationId: w.workstationId, key: expect.any(String) });
    expect(plain.data).not.toHaveProperty('actions');
    expect(plain.data).not.toHaveProperty('ranWithout');
  });
});

describe('counts and the card line', () => {
  it('counts holds for the owner (nav) and per workstation, and not for anyone else', async () => {
    await syncWorkstationHolds(ctx(), ws(), [item('hold000007'), item('hold000008')]);
    const desk = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
    expect(desk.counts.workstationHolds).toBe(2);
    const list = await ok<any>(w.t.req('GET', '/api/workstations', { cookie: w.owner.cookie }));
    expect(list.workstations.find((x: any) => x.id === w.workstationId).heldCount).toBe(2);
    const other = await w.t.userSession(uniqueEmail('other'));
    const otherDesk = await ok<any>(w.t.req('GET', '/api/desk', { cookie: other.cookie }));
    expect(otherDesk.counts.workstationHolds).toBe(0);
    await syncWorkstationHolds(ctx(), ws(), []);
    const empty = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
    expect(empty.counts.workstationHolds).toBe(0);
  });

  it('an org Admin who is not the owner does not see the item', async () => {
    const admin = await w.t.userSession(uniqueEmail('admin'));
    await w.t.addOrgMember(w.owner.id, admin.id, 'admin');
    await syncWorkstationHolds(ctx(), ws(), [item('hold000009')]);
    const desk = await ok<any>(w.t.req('GET', '/api/desk', { cookie: admin.cookie }));
    expect(desk.items.filter((i: any) => i.subkind === 'workstation_hold')).toHaveLength(0);
    const mine = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
    expect(mine.items.filter((i: any) => i.subkind === 'workstation_hold')).toHaveLength(1);
  });

  it('the card page lists the workstation while the hold is open and drops it after', async () => {
    const card = await w.card();
    await syncWorkstationHolds(ctx(), ws(), [item('hold000010')]);
    await q(`UPDATE workstation_holds SET card_id=$1 WHERE hold_id='hold000010'`, [card.id]);
    let detail = await ok<any>(w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie }));
    expect(detail.waitingOnWorkstations).toHaveLength(1);
    expect(detail.waitingOnWorkstations[0]).toMatchObject({
      workstationId: w.workstationId,
      count: 1,
      mine: true,
    });
    expect(detail.waitingOnWorkstations[0].deskItemId).toBe((await deskItems())[0]?.id);
    await syncWorkstationHolds(ctx(), ws(), []);
    detail = await ok<any>(w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie }));
    expect(detail.waitingOnWorkstations).toEqual([]);
  });
});

describe('the push notification', () => {
  it('goes out once for a new hold, not for an update', async () => {
    await syncWorkstationHolds(ctx(), ws(), [item('hold000011')]);
    await ctx().notifier.flush();
    await until(async () => send.mock.calls.length >= 1, 3000, 'a push');
    expect(send).toHaveBeenCalledTimes(1);
    await syncWorkstationHolds(ctx(), ws(), [item('hold000011', { summary: 'changed' })]);
    await ctx().notifier.flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('is not sent when Workstation approvals is off', async () => {
    await ok(
      w.t.req('PUT', '/api/push/preferences', {
        cookie: w.owner.cookie,
        body: { categories: { workstation_approvals: false } },
      }),
    );
    await syncWorkstationHolds(ctx(), ws(), [item('hold000012')]);
    await ctx().notifier.flush();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('the daily report', () => {
  it('lists holds open for more than an hour, not younger or closed ones', async () => {
    const { buildFloorDigest } = await import('../src/ceo/digest.ts');
    await syncWorkstationHolds(ctx(), ws(), [item('holdold001'), item('holdnew001'), item('holdgone01')]);
    const now = ctx().clock.now();
    await q(`UPDATE workstation_holds SET held_at=$1 WHERE hold_id='holdold001'`, [
      new Date(now.getTime() - 61 * 60_000),
    ]);
    await q(`UPDATE workstation_holds SET held_at=$1 WHERE hold_id='holdnew001'`, [
      new Date(now.getTime() - 59 * 60_000),
    ]);
    await q(`UPDATE workstation_holds SET held_at=$1 WHERE hold_id='holdgone01'`, [
      new Date(now.getTime() - 120 * 60_000),
    ]);
    await syncWorkstationHolds(ctx(), ws(), [item('holdold001'), item('holdnew001')]); // holdgone01 was decided
    const d = await buildFloorDigest(ctx().pool, w.owner.id, now, '2026-10-27');
    expect(d.localHolds).toHaveLength(1);
    expect(d.localHolds?.[0]).toMatchObject({ kind: 'devops.task', ageMinutes: 61 });
  });
});

describe('refusing and approving from the web', () => {
  it('the Desk offers no way to resolve, dismiss or answer a hold', async () => {
    await syncWorkstationHolds(ctx(), ws(), [item('hold000013')]);
    const id = (await deskItems())[0]?.id;
    for (const [path, body] of [
      ['resolve', { resolution: 'approved' }],
      ['dismiss', {}],
    ] as const) {
      const r = await w.t.req('POST', `/api/desk/${id}/${path}`, { cookie: w.owner.cookie, body });
      expect(r.status).toBe(409);
      expect(r.body.error?.code ?? r.body.code).toBe('decided_on_workstation');
    }
    expect((await deskItems()).length).toBe(1);
  });

  it('Deny: offline 409, unknown item 404, an old runner 409; otherwise a refusal command and no approval', async () => {
    const url = (id: string) => `/api/workstations/${w.workstationId}/approvals/${id}/deny`;
    expect((await w.t.req('POST', url('nothing0001'), { cookie: w.owner.cookie })).status).toBe(409);
    const old = await w.connectRunner();
    old.send('approvals.held', { items: [item('hold000014')] });
    await until(
      async () => (ctx().services.runners.get(w.workstationId)?.heldItems?.length ?? 0) === 1,
      3000,
      'reported',
    );
    expect((await w.t.req('POST', url('nothing0001'), { cookie: w.owner.cookie })).status).toBe(404);
    const refused = await w.t.req('POST', url('hold000014'), { cookie: w.owner.cookie });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('too old');
    old.close();
    await until(async () => !ctx().services.runners.isOnline(w.workstationId), 3000, 'offline');

    const runner = await w.connectRunner({ capabilities: ['approvals.deny'] });
    runner.send('approvals.held', { items: [item('hold000014')] });
    await until(
      async () => (ctx().services.runners.get(w.workstationId)?.heldItems?.length ?? 0) === 1,
      3000,
      'reported',
    );
    await ctx().services.runners.get(w.workstationId)?.heldSync;
    const before = await q(`SELECT count(*)::int AS n FROM runner_commands WHERE type='approval.deny'`);
    const r = await w.t.req('POST', url('hold000014'), { cookie: w.owner.cookie });
    expect(r.status).toBe(202);
    const cmds = await q(`SELECT type FROM runner_commands WHERE id=$1`, [r.body.commandId]);
    expect(cmds[0]?.type).toBe('approval.deny');
    expect(
      Number((await q(`SELECT count(*)::int AS n FROM runner_commands WHERE type='approval.deny'`))[0]?.n),
    ).toBe(Number(before[0]?.n) + 1);
    expect((await openRows())[0]?.deny_requested_at).not.toBeNull();
    // the runner's next report no longer holds it: the item closes
    runner.send('approvals.held', { items: [] });
    await until(async () => (await openRows()).length === 0, 3000, 'closed');
    expect(await deskItems()).toHaveLength(0);
    runner.close();
  });

  it('has no server route that approves a held item without a passkey assertion', async () => {
    const r = await w.t.req('POST', `/api/workstations/${w.workstationId}/approvals/hold000015/approve`, {
      cookie: w.owner.cookie,
      body: {},
    });
    expect(r.status).toBe(404);
  });
});

describe('expiry', () => {
  it('the reaper closes a hold whose 24 hours ran out, with its Desk item', async () => {
    await syncWorkstationHolds(ctx(), ws(), [item('hold000016')]);
    await q(
      `UPDATE workstation_holds SET expires_at = now() - interval '1 minute' WHERE hold_id='hold000016'`,
    );
    expect(await expireWorkstationHolds(ctx())).toBe(1);
    expect(await openRows()).toHaveLength(0);
    expect(await deskItems()).toHaveLength(0);
  });
});

describe('the hold of a command, for a page that waits on it', () => {
  it('only the owner of the computer gets its details; anyone else gets the state and no computer', async () => {
    const commandId = randomUUID();
    await syncWorkstationHolds(ctx(), ws(), [item('hold000017', { kind: 'recipe.write', commandId })]);
    const runners = ctx().services.runners;
    const mine = (await holdsForCommands(ctx().pool, runners, w.owner.id, [commandId])).get(commandId);
    expect(mine).toMatchObject({
      open: true,
      closeReason: null,
      computer: {
        workstationId: w.workstationId,
        holdId: 'hold000017',
        approveCommand: `${CLI} approve hold000017`,
      },
    });
    expect(mine?.computer?.name).toBeTruthy();
    expect(mine?.computer?.deskItemId).toBe((await openRows())[0]?.desk_item_id);
    const other = (await holdsForCommands(ctx().pool, runners, randomUUID(), [commandId])).get(commandId);
    expect(other).toEqual({ open: true, closeReason: null, closedAt: null, computer: null });
    const nobody = (await holdsForCommands(ctx().pool, runners, null, [commandId])).get(commandId);
    expect(nobody?.computer).toBeNull();
    expect(await waitComputer(ctx().pool, runners, randomUUID(), w.workstationId)).toBeNull();
    expect((await waitComputer(ctx().pool, runners, w.owner.id, w.workstationId))?.workstationId).toBe(
      w.workstationId,
    );
  });

  it('a hold refused from the Desk or run out is reported with its close reason', async () => {
    const denied = randomUUID();
    const expired = randomUUID();
    await syncWorkstationHolds(ctx(), ws(), [
      item('hold000018', { kind: 'recipe.write', commandId: denied }),
      item('hold000019', { kind: 'recipe.write', commandId: expired }),
    ]);
    await q(`UPDATE workstation_holds SET deny_requested_at=now() WHERE hold_id='hold000018'`);
    await q(
      `UPDATE workstation_holds SET expires_at = now() - interval '1 minute' WHERE hold_id='hold000019'`,
    );
    await expireWorkstationHolds(ctx());
    await syncWorkstationHolds(ctx(), ws(), []);
    const got = await holdsForCommands(ctx().pool, ctx().services.runners, w.owner.id, [denied, expired]);
    expect(got.get(denied)).toMatchObject({ open: false, closeReason: 'denied_from_desk' });
    expect(got.get(expired)).toMatchObject({ open: false, closeReason: 'expired' });
    expect(typeof got.get(denied)?.closedAt).toBe('string');
  });

  it('maySeeComputerHolds is the owner rule', () => {
    expect(maySeeComputerHolds('a', 'a')).toBe(true);
    expect(maySeeComputerHolds('a', 'b')).toBe(false);
    expect(maySeeComputerHolds(null, 'a')).toBe(false);
  });
});
