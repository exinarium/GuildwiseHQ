import { DESK_SUBKIND, ROUTING_EXEMPT_SUBKINDS } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * easy-runner-setup: every approval that still needs the terminal reaches the app as the exact copy-paste command. The
 * runner sends `steps` (and `command` on held items) with `approvals.held`; the server raises one desk notice each (no
 * mail), points the card that waits at it, replaces and closes them with the list, and shows them on the workstation.
 * `hello.local.windowError` raises "Approvals page could not start"; a clean hello closes it.
 */
let w: World;
let r: FakeRunner;
const CLI = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';
const ORG = '0190a000-0000-7000-8000-000000000001';
const AGENT = '0190a000-0000-7000-8000-000000000002';

beforeAll(async () => {
  w = await createWorld();
  r = await FakeRunner.connect(w.baseUrl, w.runnerToken);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const hello = (local?: Record<string, unknown>) =>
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
    ...(local ? { local } : {}),
  });

const notices = (subkind: string) =>
  q(
    `SELECT title, body, status, data, affected_card_ids FROM desk_items WHERE subkind=$1 ORDER BY created_at`,
    [subkind],
  );
const ws = async () =>
  (
    await ok<{ workstations: Array<{ id: string; localAuthority: Record<string, unknown> }> }>(
      w.t.req('GET', '/api/workstations', { cookie: w.owner.cookie }),
    )
  ).workstations.find((x) => x.id === w.workstationId);

describe('local steps', () => {
  it('raises a notice with the command, shows it on the workstation, and closes it when the step is gone', async () => {
    hello({ cli: CLI, windowPort: 47613 });
    await r.waitFor('welcome');
    const command = `${CLI} devops grant ${ORG} --agent ${AGENT}`;
    r.send('approvals.held', {
      items: [],
      steps: [
        {
          key: `devops.grant:${ORG}`,
          kind: 'devops.grant',
          summary: "let Acme Law's helper work here",
          command,
        },
      ],
    });
    await until(async () => (await notices('workstation_local_step')).length === 1, 3000, 'notice');
    const [n] = await notices('workstation_local_step');
    expect(n?.data.command).toBe(command);
    expect(n?.body).toContain(command);
    expect(n?.body).toContain('DevOps helper of this organisation');
    const la = (await ws())?.localAuthority;
    expect(la).toMatchObject({ cli: CLI, windowPort: 47613, windowError: null });
    expect((la?.steps as unknown[] | undefined)?.length).toBe(1);
    r.send('approvals.held', { items: [], steps: [] });
    await until(
      async () => (await notices('workstation_local_step')).every((x) => x.status !== 'open'),
      3000,
      'closed',
    );
  });
});

describe('the ceiling step points at the approvals page, never at setup', () => {
  it('a ceiling step without a command, and an older runner’s with `setup`, name the page and its address', async () => {
    hello({ cli: CLI, windowPort: 47613 });
    await r.waitFor('welcome');
    const ceiling = (key: string, command?: string) => ({
      key,
      kind: 'devops.ceiling',
      summary: 'DevOps asked for Docker, above the limit set on this computer',
      ...(command ? { command } : {}),
    });
    r.send('approvals.held', {
      items: [],
      steps: [ceiling('devops.ceiling:docker'), ceiling('devops.ceiling:recipe:p1', `${CLI} setup`)],
    });
    const open = async () =>
      (await notices('workstation_local_step')).filter(
        (n) => n.status === 'open' && n.data.stepKind === 'devops.ceiling',
      );
    await until(async () => (await open()).length === 2, 3000, 'ceiling notices');
    for (const n of await open()) {
      expect(n.body).toContain('Approvals on this computer > The most DevOps may get');
      expect(n.body).toContain('http://127.0.0.1:47613/#ceiling');
      expect(n.body).not.toMatch(/setup|paste this/);
      expect(n.data).not.toHaveProperty('command');
    }
    const steps = (await ws())?.localAuthority.steps as Array<Record<string, unknown>>;
    expect(steps.filter((s) => s.kind === 'devops.ceiling')).toHaveLength(2);
    expect(JSON.stringify(steps)).not.toMatch(/setup/);
    r.send('approvals.held', { items: [], steps: [] });
    await until(async () => (await open()).length === 0, 3000, 'closed');
  });
});

describe('T6: a notice the owner closed stays closed while the same held item waits', () => {
  const now = new Date();
  const heldItem = (id: string) => ({
    id,
    kind: 'deploy.exec',
    summary: `Deploy ${id}`,
    commandHash: 'c'.repeat(64),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
    command: `${CLI} approve ${id}`,
  });
  const keyed = async (suffix: string) =>
    (await notices('workstation_local_step')).filter((n) => String(n.data.key).endsWith(suffix));
  const dismiss = async (suffix: string) => {
    const open = (await q(
      `SELECT id FROM desk_items WHERE subkind='workstation_local_step' AND status='open' AND data->>'key' LIKE $1`,
      [`%${suffix}`],
    )) as Array<{ id: string }>;
    expect(open).toHaveLength(1);
    await ok(w.t.req('POST', `/api/desk/${open[0]?.id}/dismiss`, { cookie: w.owner.cookie, body: {} }));
  };

  it('an owner-closed step that is not a held item comes back while it is still needed', async () => {
    const step = {
      key: `devops.grant:${AGENT}`,
      kind: 'devops.grant',
      summary: 'let the helper work here',
      command: `${CLI} devops grant ${ORG} --agent ${AGENT}`,
    };
    r.send('approvals.held', { items: [], steps: [step] });
    await until(async () => (await keyed(step.key)).some((n) => n.status === 'open'), 3000, 'step notice');
    await dismiss(step.key);
    r.send('approvals.held', { items: [], steps: [step] });
    await until(
      async () => (await keyed(step.key)).filter((n) => n.status === 'open').length === 1,
      3000,
      'again',
    );
  });
});

describe('never held for CEO triage (only the person at the machine can act)', () => {
  it('both workstation notices are exempt from CEO routing, and are not pending triage', async () => {
    expect(ROUTING_EXEMPT_SUBKINDS).toContain(DESK_SUBKIND.workstationLocalStep);
    expect(ROUTING_EXEMPT_SUBKINDS).toContain(DESK_SUBKIND.workstationWindowError);
    const rows = await q(`SELECT triage FROM desk_items WHERE subkind='workstation_local_step'`);
    for (const r of rows) expect(r.triage).not.toBe('pending');
  });
});

describe('approvals page could not start', () => {
  it('hello.local.windowError raises the Desk notice; a clean hello closes it', async () => {
    r.close();
    r = await FakeRunner.connect(w.baseUrl, w.runnerToken);
    hello({ cli: CLI, windowError: 'another program uses port 47613' });
    await r.waitFor('welcome');
    await until(async () => (await notices('workstation_window_error')).length === 1, 3000, 'window notice');
    const [n] = await notices('workstation_window_error');
    expect(n?.title).toMatch(/^Approvals page could not start on /);
    expect(n?.body).toContain('another program uses port 47613');
    expect(n?.body).toContain(`${CLI} approvals port <new port>`);
    expect((await ws())?.localAuthority).toMatchObject({
      windowPort: null,
      windowError: 'another program uses port 47613',
    });
    r.close();
    r = await FakeRunner.connect(w.baseUrl, w.runnerToken);
    hello({ cli: CLI, windowPort: 47613 });
    await r.waitFor('welcome');
    await until(
      async () => (await notices('workstation_window_error')).every((x) => x.status !== 'open'),
      3000,
      'window notice closed',
    );
  });
});
