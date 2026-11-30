import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevOpsRequestIn } from '../src/commands/devops.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * p3 card 11 (T11a): Dismiss on a step waiting on a workstation only closes the notice. It queues no runner command, never
 * resolves a DevOps request (even when the item's data names one), and the notice stays closed while the item still waits.
 * The local hold is decided on that computer only ("the server can ask, never choose").
 */
const CLI = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld();
  r = await FakeRunner.connect(w.baseUrl, w.runnerToken);
  r.send('hello', {
    runnerVersion: '1.10.0',
    protocol: 1,
    platform: 'linux',
    hostname: 'fake-host',
    runtimes: [{ id: 'mock', version: '1', available: true, capabilities: ['shell', 'edit', 'web'] }],
    repos: [],
    vaults: [],
    activeShifts: [],
    outboxPending: 0,
    setupPending: false,
    local: { cli: CLI },
  });
  await r.waitFor('welcome');
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const now = new Date();
const heldItem = (id: string) => ({
  id,
  kind: 'devops.task',
  summary: 'DevOps: work outside the box',
  commandHash: 'b'.repeat(64),
  createdAt: now.toISOString(),
  expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
  command: `${CLI} approve ${id}`,
});

const openNotice = async (id: string) =>
  (
    await q(
      `SELECT id, status FROM desk_items WHERE subkind='workstation_local_step' AND data->>'key' LIKE $1`,
      [`%held:${id}`],
    )
  )[0];

describe('p3 card 11: Dismiss on a workstation-local step never changes the local hold', () => {
  it('queues no runner command, resolves no DevOps request (even one its data names), and stays closed on the next sync', async () => {
    r.send('approvals.held', { items: [heldItem('abcdef7777')], steps: [] });
    await until(async () => (await openNotice('abcdef7777'))?.status === 'open', 3000, 'the held notice');
    const item = (await openNotice('abcdef7777')) as { id: string };

    // Defence in depth: even an item whose data names a DevOps request waiting for an answer never resolves it (a real
    // request with its thread, so a resolve would go through if anything tried)
    const { requestId: reqId } = await withAppendTx(w.t.app.ctx.pool, (tx) =>
      createDevOpsRequestIn(w.t.app.ctx, tx, {
        workstationId: w.workstationId,
        summary: 'work outside the box',
        requestedBy: { kind: 'user', id: w.owner.id, name: 'Owner' },
      }),
    );
    await q(`UPDATE devops_requests SET status='needs_approval', approval=$2 WHERE id=$1`, [
      reqId,
      JSON.stringify({
        deskItemId: item.id,
        action: 'work outside',
        reason: 'r',
        commands: [],
        resolution: null,
      }),
    ]);
    await q(
      `UPDATE desk_items SET data = data || jsonb_build_object('devopsRequestId', $2::text) WHERE id=$1`,
      [item.id, reqId],
    );
    const requestsBefore = await q(`SELECT id, status, approval FROM devops_requests ORDER BY id`);
    const commandsBefore = await q(`SELECT id FROM runner_commands ORDER BY id`);
    const framesBefore = r.received.length;

    await ok(w.t.req('POST', `/api/desk/${item.id}/dismiss`, { cookie: w.owner.cookie, body: {} }));
    await new Promise((x) => setTimeout(x, 300));
    await r.barrier();

    expect((await openNotice('abcdef7777'))?.status).toBe('dismissed');
    expect(await q(`SELECT id, status, approval FROM devops_requests ORDER BY id`)).toEqual(requestsBefore);
    expect(await q(`SELECT 1 FROM events WHERE type='DevOpsApprovalResolved'`)).toEqual([]);
    expect(await q(`SELECT id FROM runner_commands ORDER BY id`)).toEqual(commandsBefore);
    const sent = r.received.slice(framesBefore).map((f) => f.type);
    expect(sent.filter((t) => !['rpc.response'].includes(t))).toEqual([]);

    // the runner reports the same item still held: the notice stays closed
    r.send('approvals.held', { items: [heldItem('abcdef7777')], steps: [] });
    await new Promise((x) => setTimeout(x, 300));
    const rowsNow = await q(
      `SELECT status FROM desk_items WHERE subkind='workstation_local_step' AND data->>'key' LIKE '%held:abcdef7777'`,
    );
    expect(rowsNow.map((x) => x.status)).toEqual(['dismissed']);
  });
});
