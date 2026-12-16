import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { expireWorkstationHolds, syncWorkstationHolds } from '../src/commands/workstation-holds.ts';
import { withDecisionDevice } from '../src/desk/decision-device.ts';
import { withActingAgent } from '../src/eventstore/acting.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { addMember, type Member } from './helpers/members.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

/**
 * Where a Desk decision was made, through the database: each resolve path stores its coarse device class on the item
 * (and nothing else about the client), a restore clears it, a projection rebuild keeps it, and the history lists only
 * what the person may act on, newest first, a page at a time.
 */
const VAPID = {
  AOM_VAPID_PUBLIC_KEY: 'BPublicKeyForTests',
  AOM_VAPID_PRIVATE_KEY: 'privateKeyForTests',
  AOM_VAPID_SUBJECT: 'mailto:ops@example.com',
  AOM_PUSH_OFFLINE_GRACE_SECONDS: '0',
};
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15';

let w: World;
let orgId: string;
let member: Member;
const ctx = () => w.t.app.ctx;
const system = { kind: 'system', id: null } as const;

beforeAll(async () => {
  w = await createWorld({ env: { ...VAPID, AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
  member = await addMember(w, 'viewer');
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201 });
  await q('DELETE FROM push_subscriptions');
  await q('DELETE FROM push_deliveries');
  await q('DELETE FROM desk_action_tokens');
  await syncWorkstationHolds(ctx(), { id: w.workstationId, userId: w.owner.id }, []);
  await q('DELETE FROM workstation_holds');
  await q('TRUNCATE desk_items, ledger_entries CASCADE');
  await q(`UPDATE project_members SET role='manager' WHERE user_id=$1`, [member.id]);
});

const scope = () => ({ orgId, projectId: w.projectId, audience: 'project' as const });

async function createItem(over: Record<string, unknown> = {}, sc: Record<string, unknown> = scope()) {
  const deskItemId = randomUUID();
  await ctx().store.append([
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'approval',
          title: 'Ship the thing?',
          body: '',
          options: [],
          blocking: false,
          pinned: false,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
          ...over,
        },
      } as never,
      actor: system as never,
      scope: sc as never,
    },
  ]);
  await ctx().services.push?.flush();
  return deskItemId;
}

async function raiseQuestion() {
  const deskItemId = randomUUID();
  await ctx().store.append([
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId,
          question: 'Which cache should we use?',
          blocking: false,
          pinned: false,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
        },
      } as never,
      actor: system as never,
      scope: scope() as never,
    },
  ]);
  return deskItemId;
}

/** A user-actor close appended outside any request: what every close before this change looked like. */
async function resolveAs(
  deskItemId: string,
  by: { kind: 'user'; userId: string } | { kind: 'system' },
  sc: Record<string, unknown> = scope(),
) {
  await ctx().store.append([
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemResolved',
        payload: { deskItemId, resolution: 'approved', by },
      } as never,
      actor: (by.kind === 'user' ? { kind: 'user', id: by.userId } : system) as never,
      scope: sc as never,
    },
  ]);
}

const device = async (id: string) =>
  (await q('SELECT decided_device FROM desk_items WHERE id=$1', [id]))[0]?.decided_device ?? null;
const closePayloads = (id: string) =>
  q(
    `SELECT type, payload FROM events WHERE type IN ('DeskItemResolved','QuestionAnswered')
      AND payload->>'deskItemId'=$1 ORDER BY seq`,
    [id],
  );
const req = (method: string, url: string, body: unknown, headers?: Record<string, string>) =>
  w.t.req(method as never, url, { cookie: w.owner.cookie, body, ...(headers ? { headers } : {}) });

describe('the web and phone Desk record the device of the request', () => {
  it('answer, resolve, dismiss and mark read with the phone hint store phone', async () => {
    const question = await raiseQuestion();
    const approval = await createItem();
    const dismissed = await createItem({ kind: 'alert', title: 'Gone' });
    const read = await createItem({ kind: 'alert', title: 'Read me' });
    const phone = { 'x-aom-device': 'phone' };
    await ok(req('POST', `/api/desk/${question}/answer`, { answer: 'memory' }, phone));
    await ok(req('POST', `/api/desk/${approval}/resolve`, { resolution: 'approved' }, phone));
    await ok(req('POST', `/api/desk/${dismissed}/dismiss`, {}, phone));
    await ok(req('POST', '/api/desk/mark-read', { ids: [read] }, phone));
    for (const id of [question, approval, dismissed, read]) expect(await device(id)).toBe('phone');
  });

  it('no hint, or a user-agent-like value, stores computer; the raw value is stored nowhere', async () => {
    const none = await createItem();
    const garbage = await createItem();
    await ok(req('POST', `/api/desk/${none}/resolve`, { resolution: 'approved' }));
    await ok(req('POST', `/api/desk/${garbage}/resolve`, { resolution: 'approved' }, { 'x-aom-device': UA }));
    expect(await device(none)).toBe('computer');
    expect(await device(garbage)).toBe('computer');
    const [ev] = await closePayloads(garbage);
    expect(ev!.payload.device).toBe('computer');
    expect(JSON.stringify(ev!.payload)).not.toContain('Mozilla');
    const row = (await q('SELECT to_jsonb(d)::text AS j FROM desk_items d WHERE id=$1', [garbage]))[0]!;
    expect(row.j).not.toContain('Mozilla');
  });

  it('the desk item and hold tables gain only the device column (no user-agent, address or fingerprint)', async () => {
    const cols = await q(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_name IN ('desk_items','workstation_holds')
          AND (column_name LIKE '%device%' OR column_name LIKE '%agent_string%' OR column_name LIKE '%user_agent%'
               OR column_name LIKE '%ip%addr%' OR column_name LIKE '%fingerprint%')
        ORDER BY table_name, column_name`,
    );
    expect(cols.map((c) => `${c.table_name}.${c.column_name}`)).toEqual([
      'desk_items.decided_device',
      'workstation_holds.deny_device',
    ]);
    const id = await createItem();
    await expect(q(`UPDATE desk_items SET decided_device='Mozilla/5.0' WHERE id=$1`, [id])).rejects.toThrow();
    expect(await device(id)).toBeNull();
  });
});

describe('the one-tap link', () => {
  it('stores one_tap_link, even when the request says phone', async () => {
    await ok(
      w.t.req('POST', '/api/push/subscriptions', {
        cookie: w.owner.cookie,
        body: {
          endpoint: `https://push.example.com/send/${randomUUID()}`,
          keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
        },
      }),
      201,
    );
    // a routine kind: only routine items carry one-tap links in a notification
    const id = await createItem(
      { projectId: undefined, subkind: 'taste_rule' },
      { orgId, projectId: null, audience: 'org' },
    );
    const payload = send.mock.calls.map((c) => JSON.parse(c[1] as string)).at(-1);
    const url = payload.actions.find((a: any) => a.action === 'approve').url as string;
    const token = decodeURIComponent(url.replace('/m/desk/', ''));
    const r = await req(
      'POST',
      `/api/m/desk/${encodeURIComponent(token)}/apply`,
      {},
      { 'x-aom-device': 'phone' },
    );
    expect(r.status).toBe(200);
    expect(await device(id)).toBe('one_tap_link');
  });
});

describe('closes nobody made on a device', () => {
  it('a CEO action done as the user stores no device, nor does a system close', async () => {
    const ceo = await createItem();
    const sys = await createItem();
    await withDecisionDevice('phone', () =>
      withActingAgent({ agentId: randomUUID(), actionId: randomUUID() }, () =>
        resolveAs(ceo, { kind: 'user', userId: w.owner.id }),
      ),
    );
    await withDecisionDevice('phone', () => resolveAs(sys, { kind: 'system' }));
    expect(await device(ceo)).toBeNull();
    expect(await device(sys)).toBeNull();
    for (const id of [ceo, sys]) expect((await closePayloads(id))[0]!.payload.device).toBeUndefined();
  });
});

describe('restore and rebuild', () => {
  it('a restore clears the device; a projection rebuild keeps the stored one', async () => {
    const kept = await createItem();
    // Only an item closed by Mark as read can be restored.
    const restored = await createItem({ kind: 'alert', title: 'Read me' });
    await ok(
      req('POST', `/api/desk/${kept}/resolve`, { resolution: 'approved' }, { 'x-aom-device': 'phone' }),
    );
    await ok(req('POST', '/api/desk/mark-read', { ids: [restored] }));
    expect(await device(restored)).toBe('computer');
    const res = await ok<any>(req('POST', '/api/desk/restore', { ids: [restored] }));
    expect(res.restored).toEqual([restored]);
    expect(await device(restored)).toBeNull();
    expect((await q('SELECT status FROM desk_items WHERE id=$1', [restored]))[0]!.status).toBe('open');

    await rebuildProjections(ctx().pool, ctx().store);
    expect(await device(kept)).toBe('phone');
    expect(await device(restored)).toBeNull();
  });
});

describe('a hold that closes on the workstation', () => {
  const ws = () => ({ id: w.workstationId, userId: w.owner.id });
  const hold = (id: string) => ({
    id,
    kind: 'devops.task',
    summary: 'Install the toolchain',
    commandHash: 'a'.repeat(64),
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    command: `guildwise-runner approve ${id}`,
  });
  const itemOf = async (holdId: string) =>
    (await q('SELECT desk_item_id FROM workstation_holds WHERE hold_id=$1', [holdId]))[0]!
      .desk_item_id as string;

  it('refused from the Desk: the device it was refused on; passkey relay done: passkey; else the computer itself', async () => {
    await syncWorkstationHolds(ctx(), ws(), [
      hold('dev0000001'),
      hold('dev0000002'),
      hold('dev0000003'),
      hold('dev0000004'),
    ]);
    await q(
      `UPDATE workstation_holds SET deny_requested_at=now(), deny_device='phone' WHERE hold_id='dev0000001'`,
    );
    await q(`UPDATE workstation_holds SET deny_requested_at=now() WHERE hold_id='dev0000004'`);
    await q(
      `INSERT INTO runner_commands (workstation_id, type, payload, status)
       VALUES ($1, 'approval.passkey', $2, 'done'), ($1, 'approval.passkey', $3, 'failed')`,
      [w.workstationId, { itemId: 'dev0000002' }, { itemId: 'dev0000003' }],
    );
    const ids = {
      denied: await itemOf('dev0000001'),
      passkey: await itemOf('dev0000002'),
      local: await itemOf('dev0000003'),
      deniedOld: await itemOf('dev0000004'),
    };
    await syncWorkstationHolds(ctx(), ws(), []);
    expect(await device(ids.denied)).toBe('phone');
    expect(await device(ids.passkey)).toBe('passkey');
    expect(await device(ids.local)).toBe('computer_itself');
    expect(await device(ids.deniedOld)).toBe('computer');

    const history = await ok<any>(w.t.req('GET', '/api/desk/history', { cookie: w.owner.cookie }));
    const entry = history.entries.find((e: any) => e.id === ids.passkey);
    expect(entry).toMatchObject({ device: 'passkey', decidedBy: { kind: 'user', userId: w.owner.id } });
  });

  it('a hold that expires records no device', async () => {
    await syncWorkstationHolds(ctx(), ws(), [hold('dev0000005')]);
    const id = await itemOf('dev0000005');
    await q(
      `UPDATE workstation_holds SET expires_at = now() - interval '1 minute' WHERE hold_id='dev0000005'`,
    );
    expect(await expireWorkstationHolds(ctx())).toBe(1);
    expect((await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]!.status).not.toBe('open');
    expect(await device(id)).toBeNull();
  });
});

describe('GET /api/desk/history', () => {
  const history = (qs = '', cookie = w.owner.cookie) =>
    ok<any>(w.t.req('GET', `/api/desk/history${qs}`, { cookie }));

  it('lists the closed items newest first, with "device not recorded" (null) for an old close', async () => {
    const old = await createItem({ title: 'Old one' });
    await resolveAs(old, { kind: 'user', userId: w.owner.id });
    const recent = await createItem({ title: 'Recent one' });
    await ok(
      req('POST', `/api/desk/${recent}/resolve`, { resolution: 'approved' }, { 'x-aom-device': 'phone' }),
    );
    const open = await createItem({ title: 'Still open' });

    const res = await history();
    expect(res.entries.map((e: any) => e.id)).toEqual([recent, old]);
    expect(res.entries.map((e: any) => e.id)).not.toContain(open);
    expect(res.entries[0]).toMatchObject({
      decision: 'approved',
      device: 'phone',
      decidedBy: { kind: 'user', userId: w.owner.id },
    });
    expect(res.entries[1]).toMatchObject({ device: null, decidedBy: { kind: 'user', userId: w.owner.id } });
    expect(res.nextCursor).toBeNull();
  });

  it('leaves out the items of another organization', async () => {
    const outsider = await w.t.userSession(uniqueEmail('outsider'));
    const theirs = await createItem(
      { projectId: undefined },
      { orgId: outsider.id, projectId: null, audience: 'org' },
    );
    await resolveAs(theirs, { kind: 'system' }, { orgId: outsider.id, projectId: null, audience: 'org' });
    const mine = await createItem();
    await resolveAs(mine, { kind: 'system' });
    const ids = (await history()).entries.map((e: any) => e.id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(theirs);
    expect((await history('', outsider.cookie)).entries.map((e: any) => e.id)).toEqual([theirs]);
  });

  it('shows a project manager only what they may act on, and pages across the rows it leaves out', async () => {
    // Project items with no card are the project owner's; a manual QA item addressed to the member is theirs too.
    const ownerOnly: string[] = [];
    const theirs: string[] = [];
    for (let i = 0; i < 6; i++) {
      const own = await createItem({ title: `Owner ${i}` });
      await resolveAs(own, { kind: 'system' });
      ownerOnly.push(own);
      if (i % 2 === 0) {
        const qa = await createItem({ title: `QA ${i}`, subkind: 'manual_qa', addresseeUserId: member.id });
        await resolveAs(qa, { kind: 'system' });
        theirs.push(qa);
      }
    }
    const newestFirst = [...theirs].reverse();
    const first = await history('?limit=2', member.cookie);
    expect(first.entries.map((e: any) => e.id)).toEqual(newestFirst.slice(0, 2));
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await history(`?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`, member.cookie);
    expect(second.entries.map((e: any) => e.id)).toEqual(newestFirst.slice(2));
    if (second.nextCursor) {
      const third = await history(`?limit=2&cursor=${encodeURIComponent(second.nextCursor)}`, member.cookie);
      expect(third.entries).toEqual([]);
      expect(third.nextCursor).toBeNull();
    }
    for (const page of [first, second]) for (const e of page.entries) expect(ownerOnly).not.toContain(e.id);

    // The owner sees every one of them, paged with no repeats.
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await history(`?limit=4${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...page.entries.map((e: any) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.filter((id) => ownerOnly.includes(id))).toEqual([...ownerOnly].reverse());
  });
});
