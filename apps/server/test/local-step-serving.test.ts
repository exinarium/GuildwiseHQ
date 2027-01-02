import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { invitationCount, latestInviteToken } from './helpers/mailpit.ts';
import { createWorld, ok, pairWorkstation, type Session, until, type World } from './helpers/world.ts';

/**
 * A freshly paired computer reports "finish the first-time questions on this computer" before it serves any
 * organization. The Desk notice follows the organizations it serves: it appears the moment the workstation starts
 * serving one (no further runner message, no reconnect), stays one per organization, and closes everywhere when the
 * runner reports the questions answered.
 */
let w: World;
let t: TestApp;
let orgA: string;
let n = 0;
const runners: FakeRunner[] = [];
const CLI = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';
const SETUP_STEP = {
  key: 'setup',
  kind: 'setup',
  summary: 'finish the first-time questions on this computer',
  command: `${CLI} setup`,
};

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  t = w.t;
  orgA = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
});
afterAll(async () => {
  for (const r of runners) r.close();
  await t.close();
  await closeAdminPool();
});

/** Open setup notices of a workstation, per organization. */
async function openSetup(ws: string): Promise<Record<string, number>> {
  const rs = await q(
    `SELECT org_id, count(*)::int AS n FROM desk_items
      WHERE subkind='workstation_local_step' AND status='open'
        AND data->>'workstationId'=$1 AND data->>'key' LIKE '%:setup'
      GROUP BY org_id`,
    [ws],
  );
  return Object.fromEntries(rs.map((r) => [r.org_id as string, r.n as number]));
}
const allSetup = (ws: string) =>
  q(
    `SELECT org_id, status FROM desk_items
      WHERE subkind='workstation_local_step' AND data->>'workstationId'=$1 AND data->>'key' LIKE '%:setup'`,
    [ws],
  );
/** Gives the server time to run a sync that is not expected to change anything. */
async function settle(r: FakeRunner) {
  r.heartbeat();
  await r.barrier();
  await new Promise((res) => setTimeout(res, 300));
}

async function connect(token: string): Promise<FakeRunner> {
  const r = await FakeRunner.connect(w.baseUrl, token);
  runners.push(r);
  r.hello({ local: { cli: CLI } });
  await r.waitFor('welcome');
  return r;
}
const reportSteps = (r: FakeRunner, steps: unknown[]) => r.send('approvals.held', { items: [], steps });

/** A fresh user whose new workstation serves no organization (its own one switched off). */
async function freshComputer(label: string): Promise<Session & { ws: string; token: string }> {
  const u = await t.userSession(uniqueEmail(label));
  const p = await pairWorkstation(t, u, `${label}-box`);
  await ok(
    t.req('PUT', `/api/workstations/${p.workstationId}/orgs/${u.id}`, {
      cookie: u.cookie,
      body: { serving: false },
    }),
  );
  const serving = await q(`SELECT 1 FROM workstation_org_serving WHERE workstation_id=$1 AND serving`, [
    p.workstationId,
  ]);
  expect(serving).toHaveLength(0);
  return { ...u, ws: p.workstationId, token: p.runnerToken };
}

/** The world's owner invites `u` into organization A; `u` accepts, serving A with `serve`. */
async function joinA(u: Session, serve: string[]) {
  // count invitations only: the new-computer notice of the paired computer is no invitation
  const before = await invitationCount(u.email);
  await ok(
    t.req('POST', '/api/org/invitations', {
      cookie: w.owner.cookie,
      headers: { 'x-aom-org': orgA },
      body: { email: u.email, role: 'member', projectIds: [w.projectId] },
    }),
    201,
  );
  const token = await latestInviteToken(u.email, ORIGIN, before + 1);
  await ok(
    t.req('POST', `/api/invitations/${token}/accept-existing`, {
      cookie: u.cookie,
      body: { serveWorkstationIds: serve },
    }),
    201,
  );
}

describe('the first-time questions notice follows the organizations a workstation serves', () => {
  let u: Session & { ws: string; token: string };
  let r: FakeRunner;
  let orgB: string;

  it('is shown at once when the workstation starts serving its first organization', async () => {
    u = await freshComputer('fresh');
    r = await connect(u.token);
    reportSteps(r, [SETUP_STEP]);
    await settle(r);
    expect(await allSetup(u.ws)).toHaveLength(0);

    await joinA(u, [u.ws]);
    // no further runner message
    await until(async () => (await openSetup(u.ws))[orgA] === 1, 5000, 'notice in A');
    expect(await openSetup(u.ws)).toEqual({ [orgA]: 1 });
  });

  it('stays one per organization after a repeated report, a reconnect and a hire onto the workstation', async () => {
    reportSteps(r, [SETUP_STEP]);
    await settle(r);
    r.close();
    await r.waitClosed();
    r = await connect(u.token);
    reportSteps(r, [SETUP_STEP]);
    await settle(r);
    // a hire onto the workstation by its owner (serving A again, a new agent there)
    await ok(
      t.req('POST', '/api/agents', {
        cookie: u.cookie,
        headers: { 'x-aom-org': orgA },
        body: {
          name: `Local${++n}`,
          roleKey: 'builder',
          seniority: 'junior',
          workstationId: u.ws,
          projectId: w.projectId,
          runtime: 'mock',
          model: 'mock',
        },
      }),
      201,
    );
    await settle(r);
    expect(await openSetup(u.ws)).toEqual({ [orgA]: 1 });
    // the first notice was never replaced or closed
    expect(await allSetup(u.ws)).toHaveLength(1);
  });

  it('a second organization gets its own notice, still one each', async () => {
    orgB = await t.createOrg(w.owner.id, 'Second org');
    await t.addOrgMember(orgB, u.id, 'member');
    await ok(
      t.req('PUT', `/api/workstations/${u.ws}/orgs/${orgB}`, { cookie: u.cookie, body: { serving: true } }),
    );
    await until(async () => (await openSetup(u.ws))[orgB] === 1, 5000, 'notice in B');
    await settle(r);
    expect(await openSetup(u.ws)).toEqual({ [orgA]: 1, [orgB]: 1 });
  });

  it('switching an organization off closes its notice only', async () => {
    await ok(
      t.req('PUT', `/api/workstations/${u.ws}/orgs/${orgB}`, { cookie: u.cookie, body: { serving: false } }),
    );
    await until(async () => (await openSetup(u.ws))[orgB] === undefined, 5000, 'B closed');
    expect(await openSetup(u.ws)).toEqual({ [orgA]: 1 });
    await ok(
      t.req('PUT', `/api/workstations/${u.ws}/orgs/${orgB}`, { cookie: u.cookie, body: { serving: true } }),
    );
    await until(async () => (await openSetup(u.ws))[orgB] === 1, 5000, 'notice in B again');
    expect(await openSetup(u.ws)).toEqual({ [orgA]: 1, [orgB]: 1 });
  });

  it('closes in every organization when the runner reports the questions answered', async () => {
    reportSteps(r, []);
    await until(async () => Object.keys(await openSetup(u.ws)).length === 0, 5000, 'all closed');
    const all = await allSetup(u.ws);
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(all.filter((x) => x.status === 'open')).toEqual([]);
    expect(new Set(all.map((x) => x.org_id))).toEqual(new Set([orgA, orgB]));
  });
});

describe('no known step list', () => {
  it('a runner that never connected: serving succeeds and no notice is raised', async () => {
    const u = await freshComputer('offline');
    await joinA(u, [u.ws]);
    const serving = await q(
      `SELECT serving FROM workstation_org_serving WHERE workstation_id=$1 AND org_id=$2`,
      [u.ws, orgA],
    );
    expect(serving[0]?.serving).toBe(true);
    await new Promise((res) => setTimeout(res, 300));
    expect(await allSetup(u.ws)).toHaveLength(0);
  });

  it('a runner that said hello but reported no steps yet: nothing until it reports, then one notice', async () => {
    const u = await freshComputer('hello-only');
    const r = await connect(u.token);
    await joinA(u, [u.ws]);
    await settle(r);
    expect(await allSetup(u.ws)).toHaveLength(0);
    reportSteps(r, [SETUP_STEP]);
    await until(async () => (await openSetup(u.ws))[orgA] === 1, 5000, 'notice in A');
    expect(await openSetup(u.ws)).toEqual({ [orgA]: 1 });
  });
});
