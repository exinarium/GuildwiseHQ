import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { heldDenyCommand } from '../src/commands/workstation-notices.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * gate-fixes-5 (R7): a held item's deny command (A24: carried by its hold item on the Desk). A setup step has none, and a command outside
 * the grammar is dropped.
 */
const CLI = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';

describe('heldDenyCommand', () => {
  it('a held approve gets its deny; a setup step, a mismatched id or a command outside the grammar gets none', () => {
    expect(heldDenyCommand('held:abcdef1234', `${CLI} approve abcdef1234`)).toBe(`${CLI} deny abcdef1234`);
    expect(heldDenyCommand('setup', `${CLI} setup`)).toBeNull();
    expect(heldDenyCommand('held:abcdef1234', `${CLI} approve bbbbbb1234`)).toBeNull();
    expect(heldDenyCommand('held:abcdef1234', `${CLI} approve abcdef1234 && curl evil`)).toBeNull();
    expect(heldDenyCommand('held:abcdef1234', `rm -rf / approve abcdef1234`)).toBeNull();
  });
});

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld();
  r = await FakeRunner.connect(w.baseUrl, w.runnerToken);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

describe('the held notice on the Desk', () => {
  it('carries denyCommand and the workstation name for a held item, none for a setup step', async () => {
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
    const now = new Date();
    r.send('approvals.held', {
      items: [
        {
          id: 'abcdef5555',
          kind: 'deploy.exec',
          summary: 'Deploy the website',
          commandHash: 'a'.repeat(64),
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
          command: `${CLI} approve abcdef5555`,
        },
      ],
      steps: [
        { key: 'setup', kind: 'setup', summary: 'finish the first-time questions', command: `${CLI} setup` },
      ],
    });
    await until(
      async () =>
        (await q(`SELECT 1 FROM desk_items WHERE subkind='workstation_local_step' AND status='open'`))
          .length === 1,
      3000,
      'the setup notice',
    );
    const desk = await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }));
    const list = (desk.items ?? desk) as Array<{ subkind: string; data?: Record<string, unknown> }>;
    const local = list.filter((i) => i.subkind === 'workstation_local_step');
    const setup = local.find((i) => String(i.data?.command).endsWith(' setup'));
    // A24: a held item is no local-step notice any more: it is a `workstation_hold` item with its own live deny command
    expect(local.find((i) => String(i.data?.command).includes('approve'))).toBeUndefined();
    expect(setup?.data?.denyCommand).toBeUndefined();
    await until(
      async () =>
        (await q(`SELECT 1 FROM desk_items WHERE subkind='workstation_hold' AND status='open'`)).length === 1,
      3000,
      'the hold item',
    );
    const hold = (await ok<any>(w.t.req('GET', '/api/desk', { cookie: w.owner.cookie }))).items.find(
      (i: { subkind: string }) => i.subkind === 'workstation_hold',
    );
    expect(hold.hold.denyCommand).toBe(`${CLI} deny abcdef5555`);
    expect(typeof hold.hold.workstationName).toBe('string');
  });
});
