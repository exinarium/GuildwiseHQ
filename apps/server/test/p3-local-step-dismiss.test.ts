import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

const openHold = async (id: string) =>
  (
    await q(
      `SELECT d.id, d.status FROM desk_items d WHERE d.subkind='workstation_hold' AND d.data->>'holdId' = $1`,
      [id],
    )
  )[0];

describe('p3 card 11 (A24): the Desk never changes a local hold except by relaying a refusal', () => {
  it('Dismiss on the hold item is refused, queues no runner command and resolves no DevOps request', async () => {
    r.send('approvals.held', { items: [heldItem('abcdef7777')], steps: [] });
    await until(async () => (await openHold('abcdef7777'))?.status === 'open', 3000, 'the hold item');
    const item = (await openHold('abcdef7777')) as { id: string };
    const requestsBefore = await q(`SELECT id, status, approval FROM devops_requests ORDER BY id`);
    const commandsBefore = await q(`SELECT id FROM runner_commands ORDER BY id`);

    const res = await w.t.req('POST', `/api/desk/${item.id}/dismiss`, { cookie: w.owner.cookie, body: {} });
    expect(res.status).toBe(409);

    expect((await openHold('abcdef7777'))?.status).toBe('open');
    expect(await q(`SELECT id, status, approval FROM devops_requests ORDER BY id`)).toEqual(requestsBefore);
    expect(await q(`SELECT 1 FROM events WHERE type='DevOpsApprovalResolved'`)).toEqual([]);
    expect(await q(`SELECT id FROM runner_commands ORDER BY id`)).toEqual(commandsBefore);
  });
});
