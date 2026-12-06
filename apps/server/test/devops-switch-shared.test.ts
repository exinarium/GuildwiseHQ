import { randomUUID } from 'node:crypto';
import { DESK_SUBKIND } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { userActor } from '../src/commands/common.ts';
import { releaseSwitchItem, settleSwitchItemsOn, switchSubjectKey } from '../src/commands/devops.ts';
import { devopsRetireEvents } from '../src/commands/devops-retire.ts';
import { environmentQuestionAnswered } from '../src/commands/env-questions.ts';
import type { Row } from '../src/db/sql.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * A12.3: requests blocked by the same switch (and folder) on one workstation share ONE Desk item; the switch (or Always)
 * resumes all of them; Allow once or a rejection of the item's primary hands the item to the next request.
 */
let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ hello: false });
  r.hello({ local: { cli: '/home/x/.local/bin/guildwise-runner' } });
  await r.waitFor('welcome');
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const dispatcher = () => w.t.app.ctx.services.dispatcher;
const post = <T = any>(url: string, body: unknown = {}, status = 200) =>
  ok<T>(w.t.req('POST', url, { cookie: w.owner.cookie, body }), status);
const statusOf = async (id: string) =>
  (await q('SELECT status FROM devops_requests WHERE id=$1', [id]))[0]?.status as string;
const approvalOf = async (id: string) =>
  (await q('SELECT approval FROM devops_requests WHERE id=$1', [id]))[0]!.approval;
const openSwitchItems = async () =>
  q(
    `SELECT id, repeat_count, data FROM desk_items WHERE status='open' AND subkind='devops' ORDER BY created_at`,
  );
const resetAccess = () =>
  ok(
    w.t.req('PATCH', `/api/workstations/${w.workstationId}/devops-access`, {
      cookie: w.owner.cookie,
      body: { allowInstall: false, allowDocker: false, allowedPaths: [] },
    }),
  );

beforeEach(async () => {
  dispatcher().cooldown.clear();
  await resetAccess();
  // nothing from an earlier case stays in the way
  await q(`UPDATE desk_items SET status='dismissed' WHERE status='open' AND subkind='devops'`);
  await q(
    `UPDATE devops_requests SET status='failed' WHERE workstation_id=$1 AND status IN ('queued','needs_approval')`,
    [w.workstationId],
  );
});

async function blockedRequest(summary: string, data: Record<string, unknown>) {
  const created = await post('/api/devops/requests', { workstationId: w.workstationId, summary }, 201);
  dispatcher().cooldown.clear();
  const from = r.received.length;
  await dispatcher().run();
  const start = await r.waitFor(
    'shift.start',
    (f) => f.kind === 'devops' && f.devops?.requestId === created.request.id,
    5000,
    from,
  );
  r.accepted(start.shiftId);
  r.started(start.shiftId);
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [start.shiftId, 'running']))[0],
  );
  const { reportId } = r.report(start.shiftId, {
    kind: 'outcome',
    outcomeId: 'devops_approval',
    note: 'blocked',
    data,
  });
  expect((await r.waitFor('shift.report.result', (f) => f.reportId === reportId)).accepted).toBe(true);
  r.ended(start.shiftId, 'reported');
  await until(async () => (await statusOf(created.request.id)) === 'needs_approval');
  return created.request.id as string;
}

const pathsAsk = (folder: string, cmd: string) => ({
  action: `write in ${folder}`,
  reason: 'writing there is off',
  commands: [cmd],
  blockedBy: 'allowedPaths',
  alwaysPath: folder,
});

describe('one Desk item per (workstation, switch, folder)', () => {
  it('two requests for the same folder share one item with a counter; another folder or switch has its own', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const apA = await approvalOf(a);
    const apB = await approvalOf(b);
    expect(apB.deskItemId).toBe(apA.deskItemId);
    let items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(Number(items[0]!.repeat_count)).toBe(2);
    // the item keeps the primary's exact command and buttons
    expect(items[0]!.data).toMatchObject({ requestId: a, exactCommand: 'git clone x /srv/app/a' });
    const thread = await q(
      `SELECT payload FROM events WHERE type='ThreadMessagePosted' AND payload::text LIKE $1`,
      ['%one Desk item covers them all%'],
    );
    expect(thread).toHaveLength(1);

    await blockedRequest('clone c', pathsAsk('/srv/other', 'git clone z /srv/other/c'));
    await blockedRequest('install', {
      action: 'install pnpm',
      reason: 'installs are off',
      commands: ['aom devops install pnpm'],
      blockedBy: 'allowInstall',
    });
    items = await openSwitchItems();
    expect(items).toHaveLength(3);
  });

  it('a paths request that names no folder is never shared', async () => {
    const ask = {
      action: 'write somewhere',
      reason: 'off',
      commands: ['touch /x/y'],
      blockedBy: 'allowedPaths',
    };
    const a = await blockedRequest('one', ask);
    const b = await blockedRequest('two', ask);
    expect((await approvalOf(a)).deskItemId).not.toBe((await approvalOf(b)).deskItemId);
    expect(await openSwitchItems()).toHaveLength(2);
  });

  it('the subject key is stable per folder and short for a very long one', () => {
    const k = (p?: string) => switchSubjectKey('ws', 'allowedPaths', { alwaysPath: p, requestId: 'r1' });
    expect(k('/srv/app/')).toBe(k('/srv/app'));
    expect(k('/srv/app')).not.toBe(k('/srv/other'));
    expect(k(undefined)).toBe('devops_switch:ws:allowedPaths:r1');
    expect(k(`/${'a'.repeat(500)}`).length).toBeLessThan(80);
    expect(switchSubjectKey('ws', 'allowInstall', { requestId: 'r1' })).toBe(
      'devops_switch:ws:allowInstall:-',
    );
  });
});

describe('answers on a shared item', () => {
  it('turning the switch on resumes every waiting request, closes the item once and raises nothing new', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const before = (await q(`SELECT count(*)::int AS n FROM desk_items WHERE subkind='devops'`))[0]!.n;
    await ok(
      w.t.req('PATCH', `/api/workstations/${w.workstationId}/devops-access`, {
        cookie: w.owner.cookie,
        body: { allowedPaths: ['/srv/app'] },
      }),
    );
    expect(await statusOf(a)).toBe('queued');
    expect(await statusOf(b)).toBe('queued');
    expect(await openSwitchItems()).toHaveLength(0);
    expect((await q(`SELECT count(*)::int AS n FROM desk_items WHERE subkind='devops'`))[0]!.n).toBe(before);
  });

  it('Allow once answers the primary; the next request gets its own item with its own command', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const c = await blockedRequest('clone c', pathsAsk('/srv/app', 'git clone z /srv/app/c'));
    const oldItem = (await approvalOf(a)).deskItemId as string;
    await post(`/api/devops/requests/${a}/resolve`, { resolution: 'approved', scope: 'once' });
    expect(await statusOf(a)).toBe('queued');
    expect((await q(`SELECT status FROM desk_items WHERE id=$1`, [oldItem]))[0]!.status).not.toBe('open');
    const items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toMatchObject({
      requestId: b,
      exactCommand: 'git clone y /srv/app/b',
      allowOnce: true,
    });
    expect(Number(items[0]!.repeat_count)).toBe(2);
    expect((await approvalOf(b)).deskItemId).toBe(items[0]!.id);
    expect((await approvalOf(c)).deskItemId).toBe(items[0]!.id);
    expect(await q(`SELECT 1 FROM events WHERE type='DevOpsApprovalItemMoved'`)).toHaveLength(2);
    // the answered request's outcome is its own: the others still wait
    expect(await statusOf(b)).toBe('needs_approval');
    expect(await statusOf(c)).toBe('needs_approval');
  });

  it('rejecting the primary hands the item over the same way', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    await post(`/api/devops/requests/${a}/resolve`, { resolution: 'rejected' });
    expect(await statusOf(a)).toBe('failed');
    const items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toMatchObject({ requestId: b, exactCommand: 'git clone y /srv/app/b' });
    // answering the new item answers b, and nothing is left open
    await post(`/api/devops/requests/${b}/resolve`, { resolution: 'rejected' });
    expect(await openSwitchItems()).toHaveLength(0);
  });

  it('Always allow on the primary resumes the others and leaves no item', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    await post(`/api/devops/requests/${a}/resolve`, { resolution: 'approved', scope: 'always' });
    expect(await statusOf(b)).toBe('queued');
    expect(await openSwitchItems()).toHaveLength(0);
  });
});

describe('a request that leaves a shared item without an answer', () => {
  const release = (id: string) =>
    withAppendTx(w.t.app.ctx.pool, (tx) =>
      releaseSwitchItem(w.t.app.ctx, tx, id, { userId: w.owner.id }, 'cancelled'),
    );

  it('an attached request leaving keeps the item open for the others', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    await release(b);
    const items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toMatchObject({ requestId: a });
  });

  it('the primary leaving hands the item to the next; the last one leaving closes it', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    await release(a);
    let items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toMatchObject({ requestId: b });
    await q(`UPDATE devops_requests SET status='failed' WHERE id=$1`, [a]);
    await release(b);
    items = await openSwitchItems();
    expect(items).toHaveLength(0);
  });
});

describe('cancelling a request that waits on a shared item', () => {
  const cancel = (id: string) => post(`/api/devops/requests/${id}/cancel`, { source: 'desk' });

  it('cancelling an attached request keeps the item open for the primary, which can still be answered', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const item = (await approvalOf(a)).deskItemId as string;
    await cancel(b);
    expect(await statusOf(b)).toBe('cancelled');
    const items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe(item);
    expect(items[0]!.data).toMatchObject({ requestId: a, devopsRequestId: a });
    await post(`/api/devops/requests/${a}/resolve`, { resolution: 'approved', scope: 'once' });
    expect(await statusOf(a)).toBe('queued');
    expect(await openSwitchItems()).toHaveLength(0);
  });

  it('cancelling the primary hands the item to the next request, which can still be answered', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const oldItem = (await approvalOf(a)).deskItemId as string;
    await cancel(a);
    expect(await statusOf(a)).toBe('cancelled');
    expect((await q(`SELECT status FROM desk_items WHERE id=$1`, [oldItem]))[0]!.status).not.toBe('open');
    const items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toMatchObject({
      requestId: b,
      devopsRequestId: b,
      exactCommand: 'git clone y /srv/app/b',
    });
    expect((await approvalOf(b)).deskItemId).toBe(items[0]!.id);
    expect(await statusOf(b)).toBe('needs_approval');
    await post(`/api/devops/requests/${b}/resolve`, { resolution: 'approved', scope: 'once' });
    expect(await statusOf(b)).toBe('queued');
    expect(await openSwitchItems()).toHaveLength(0);
  });

  it('cancelling the only request on an item closes it', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    await cancel(a);
    expect(await openSwitchItems()).toHaveLength(0);
  });
});

describe('an environment question answered while requests wait on a shared item', () => {
  it('withdrawing one request leaves the item open for the other', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    await q(`UPDATE devops_requests SET problem_key='env-p1' WHERE id=$1`, [a]);
    const orgId = (await q('SELECT org_id FROM devops_requests WHERE id=$1', [a]))[0]!.org_id as string;
    await withAppendTx(w.t.app.ctx.pool, (tx) =>
      environmentQuestionAnswered(
        w.t.app.ctx,
        tx,
        {
          id: '00000000-0000-4000-8000-000000000001',
          org_id: orgId,
          subkind: DESK_SUBKIND.environmentProblem,
          subject_key: 'env-p1',
          title: 'q',
        } as any,
        'fixed',
        'fixed it',
        {
          user: { id: w.owner.id, displayName: 'Owner' },
          actor: { kind: 'user', userId: w.owner.id },
        } as any,
        [],
      ),
    );
    expect(await statusOf(a)).toBe('failed');
    expect(await statusOf(b)).toBe('needs_approval');
    const items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toMatchObject({ requestId: b, exactCommand: 'git clone y /srv/app/b' });
    expect((await approvalOf(b)).deskItemId).toBe(items[0]!.id);
  });
});

describe("hand-over takes the next request's own offer", () => {
  it('a switch-only Docker request after a command request shows no stale command', async () => {
    const dockerAsk = (cmds: string[], once?: false) => ({
      action: 'docker',
      reason: 'docker is off',
      commands: cmds,
      blockedBy: 'allowDocker',
      ...(once === false ? { onceOffered: false } : {}),
    });
    const a = await blockedRequest('docker a', dockerAsk(['docker ps']));
    const b = await blockedRequest('docker b', dockerAsk(['docker ps'], false));
    await post(`/api/devops/requests/${a}/resolve`, { resolution: 'approved', scope: 'once' });
    const items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toMatchObject({ requestId: b, allowOnce: false });
    expect((items[0]!.data as any).exactCommand).toBeUndefined();
  });
});

// ------------------------------------------------------------------ the count, retire and Always (GWP-29 leftovers)

const itemRow = async (id: string) =>
  (
    await q('SELECT status, repeat_count, answer_option, answered_by, data FROM desk_items WHERE id=$1', [id])
  )[0]!;
/** The Desk DTO's count: "<n> more requests wait" is repeatCount - 1; no repeatCount means no line. */
const dtoCount = async (id: string) => {
  const res = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
  const dto = (res.items as any[]).find((i) => i.id === id);
  expect(dto, 'the item is on the Desk').toBeTruthy();
  return dto.repeatCount as number | undefined;
};
const releaseIt = (id: string) =>
  withAppendTx(w.t.app.ctx.pool, (tx) =>
    releaseSwitchItem(w.t.app.ctx, tx, id, { userId: w.owner.id }, 'finished'),
  );

describe('the count of a shared item follows the requests still attached', () => {
  it('attach three, cancel one, finish one: count and text follow, never below one', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const c = await blockedRequest('clone c', pathsAsk('/srv/app', 'git clone z /srv/app/c'));
    const item = (await approvalOf(a)).deskItemId as string;
    expect(Number((await itemRow(item)).repeat_count)).toBe(3);
    expect(await dtoCount(item)).toBe(3); // "2 more requests wait"
    const thread = await q(
      `SELECT payload->>'body' AS body FROM events WHERE type='ThreadMessagePosted' AND payload::text LIKE $1
        ORDER BY seq`,
      ['%one Desk item covers them all%'],
    );
    // b and c (the latest two; events from earlier cases stay in the table)
    expect(thread.slice(-2).map((t) => /like (\d+) other/.exec(String(t.body))?.[1])).toEqual(['1', '2']);

    // cancel c: down to 2, by a recount (not a raise)
    await post(`/api/devops/requests/${c}/cancel`, { source: 'desk' });
    expect(await statusOf(c)).toBe('cancelled');
    expect((await itemRow(item)).status).toBe('open');
    expect(Number((await itemRow(item)).repeat_count)).toBe(2);
    expect(await dtoCount(item)).toBe(2); // "1 more request waits"
    const recounted = await q(
      `SELECT payload FROM events WHERE type='DeskItemRecounted' AND payload->>'deskItemId'=$1`,
      [item],
    );
    expect(recounted.map((e) => e.payload.count)).toEqual([2]);

    // b finishes (fails) and leaves: down to 1, and the Desk shows no "more requests" line
    await q(`UPDATE devops_requests SET status='failed' WHERE id=$1`, [b]);
    await releaseIt(b);
    expect((await itemRow(item)).status).toBe('open');
    expect(Number((await itemRow(item)).repeat_count)).toBe(1);
    expect(await dtoCount(item)).toBeUndefined();
    expect((await itemRow(item)).data).toMatchObject({ requestId: a });

    // the same leave again changes nothing, and the last one leaving closes the item (never 0 while open)
    await releaseIt(b);
    expect(Number((await itemRow(item)).repeat_count)).toBe(1);
    await post(`/api/devops/requests/${a}/cancel`, { source: 'desk' });
    expect((await itemRow(item)).status).not.toBe('open');
    expect(Number((await itemRow(item)).repeat_count)).toBeGreaterThanOrEqual(1);
  });

  it('the item handed over counts the requests that moved to it', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    await blockedRequest('clone c', pathsAsk('/srv/app', 'git clone z /srv/app/c'));
    await post(`/api/devops/requests/${a}/resolve`, { resolution: 'approved', scope: 'once' });
    const items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(Number(items[0]!.repeat_count)).toBe(2);
    // the new item's primary leaves: the next item holds one request
    await post(`/api/devops/requests/${(items[0]!.data as any).requestId}/cancel`, { source: 'desk' });
    const next = await openSwitchItems();
    expect(next).toHaveLength(1);
    expect(Number(next[0]!.repeat_count)).toBe(1);
  });
});

describe('retiring one of two DevOps engineers on one workstation', () => {
  /**
   * Today one engineer serves one organization on a workstation, so the second engineer (of another organization) and
   * its request on the same switch item are built with SQL.
   */
  async function secondEngineerOn(requestId: string): Promise<Row> {
    const other = randomUUID();
    await q(
      `INSERT INTO users (id, email, display_name, password_hash, kind, status, created_at)
       VALUES ($1, $2, 'Other', 'x', 'user', 'active', now())`,
      [other, `devops-other-${other}@example.test`],
    );
    await q(
      `INSERT INTO organizations (id, name, owner_user_id, status, status_changed_at, plan, created_via, created_at)
       VALUES ($1, 'Other org', $1, 'active', now(), 'free', 'cli', now())`,
      [other],
    );
    const first = (await q(`SELECT devops_agent_id FROM devops_requests WHERE id=$1`, [requestId]))[0]!
      .devops_agent_id as string;
    const id = randomUUID();
    await q(
      `INSERT INTO agents
       SELECT (jsonb_populate_record(a, jsonb_build_object('id', $2::text, 'org_id', $3::text, 'name', 'Second DevOps'))).*
         FROM agents a WHERE a.id=$1`,
      [first, id, other],
    );
    await q(`UPDATE devops_requests SET devops_agent_id=$2 WHERE id=$1`, [requestId, id]);
    return (await q('SELECT id, org_id, name, workstation_id FROM agents WHERE id=$1', [id]))[0]!;
  }
  const retire = (agent: Row) =>
    withAppendTx(w.t.app.ctx.pool, async (tx) => {
      const ctx = w.t.app.ctx;
      await ctx.store.append(
        await devopsRetireEvents(tx, {
          agents: [agent],
          reason: 'serving_off',
          actor: userActor(w.owner.id),
          by: w.owner.id,
          keepSwitchItems: true,
        }),
        { tx },
      );
      await settleSwitchItemsOn(ctx, tx, w.workstationId, { userId: w.owner.id }, 'retired');
    });

  it('the item stays open for the other engineer’s request; the last one leaving closes it', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const item = (await approvalOf(a)).deskItemId as string;
    const second = await secondEngineerOn(b);
    expect(Number((await itemRow(item)).repeat_count)).toBe(2);

    await retire(second);
    expect(await statusOf(b)).toBe('failed');
    expect(await statusOf(a)).toBe('needs_approval');
    const row = await itemRow(item);
    expect(row.status).toBe('open');
    expect(row.data).toMatchObject({ requestId: a });
    expect(Number(row.repeat_count)).toBe(1);
    const attached = await q(
      `SELECT id FROM devops_requests WHERE approval->>'deskItemId'=$1 AND status='needs_approval'`,
      [item],
    );
    expect(attached.map((x) => x.id)).toEqual([a]);

    // the last attached request finishing closes it
    await q(`UPDATE devops_requests SET status='failed' WHERE id=$1`, [a]);
    await releaseIt(a);
    expect((await itemRow(item)).status).not.toBe('open');
    expect(await openSwitchItems()).toHaveLength(0);
  });

  it('the retired engineer’s request was the primary: the item goes to the remaining request', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const old = (await approvalOf(a)).deskItemId as string;
    await retire(await secondEngineerOn(a));
    expect(await statusOf(a)).toBe('failed');
    expect((await itemRow(old)).status).not.toBe('open');
    const items = await openSwitchItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toMatchObject({ requestId: b });
    expect(Number(items[0]!.repeat_count)).toBe(1);
    expect((await approvalOf(b)).deskItemId).toBe(items[0]!.id);
  });
});

describe('Always on a shared item through the Desk resolve', () => {
  const endState = async (item: string, ids: string[]) => {
    const access = (await q('SELECT devops_access FROM workstations WHERE id=$1', [w.workstationId]))[0]!
      .devops_access;
    const resolved = await q(
      `SELECT payload FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`,
      [item],
    );
    const row = await itemRow(item);
    return {
      allowedPaths: access.allowedPaths,
      statuses: await Promise.all(ids.map(statusOf)),
      open: (await openSwitchItems()).length,
      answerOption: row.answer_option,
      answeredBy: row.answered_by,
      resolvedScope: (row.data as any)?.resolvedScope,
      resolved: resolved.map((e) => ({ resolution: e.payload.resolution, scope: e.payload.scope })),
    };
  };
  const expected = {
    allowedPaths: ['/srv/app'],
    statuses: ['queued', 'queued'],
    open: 0,
    answerOption: 'approved',
    resolvedScope: 'always',
    resolved: [{ resolution: 'approved', scope: 'always' }],
  };

  it('records Always (not acknowledged) and ends as the dedicated resolve does', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const item = (await approvalOf(a)).deskItemId as string;
    await post(`/api/desk/${item}/resolve`, { resolution: 'approved', scope: 'always' });
    expect(await endState(item, [a, b])).toEqual({ ...expected, answeredBy: w.owner.id });
    // the answered request is approved; the other one is back in the queue, not approved
    expect((await approvalOf(a)).resolution).toBe('approved');
    expect((await approvalOf(b)).resolution ?? null).toBeNull();
  });

  it('the dedicated DevOps resolve ends the same way', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const item = (await approvalOf(a)).deskItemId as string;
    await post(`/api/devops/requests/${a}/resolve`, { resolution: 'approved', scope: 'always' });
    expect(await endState(item, [a, b])).toEqual({ ...expected, answeredBy: w.owner.id });
    expect((await approvalOf(a)).resolution).toBe('approved');
    expect((await approvalOf(b)).resolution ?? null).toBeNull();
  });

  it('a Desk approve without a scope stays Allow once', async () => {
    const a = await blockedRequest('clone a', pathsAsk('/srv/app', 'git clone x /srv/app/a'));
    const b = await blockedRequest('clone b', pathsAsk('/srv/app', 'git clone y /srv/app/b'));
    const item = (await approvalOf(a)).deskItemId as string;
    await post(`/api/desk/${item}/resolve`, { resolution: 'approved' });
    const state = await endState(item, [a, b]);
    expect(state.allowedPaths).toEqual([]);
    expect(state.statuses).toEqual(['queued', 'needs_approval']);
    expect(state.resolvedScope).toBeUndefined();
    expect(state.resolved).toEqual([{ resolution: 'approved', scope: undefined }]);
  });
});
