import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { addMember, connectMemberRunner, type Member } from './helpers/members.ts';
import { createWorld, MOCK_RUNTIME, ok, pairWorkstation, type Session, type World } from './helpers/world.ts';

/**
 * GWP-573: a runner's `vault.status`, `hello.vaults` and `capabilities.project.report` are acted on only for a vault or a
 * project the computer's user may use (the GWP-536 membership rule). A refused message writes nothing, queues nothing,
 * raises or closes no desk notice and sends nothing back; the server logs it with the check it failed.
 *
 * Fixtures: organization A with project P. Its Owner U1 runs the world's computer (`rA`), with the project vault V of P
 * and the organization vault O. U2 is an organization Member who is not on P. U3 is a former (removed) member of P who
 * is also an organization Member. Organization B has U4, with its own project.
 */

let w: World;
let rA: FakeRunner;
let orgA: string;
let vaultP: string;
let vaultO: string;
let u2: Session;
let u2ws: string;
let u2r: FakeRunner;
let u3: Member;
let u3r: FakeRunner;
let u4: Session;
let u4ws: string;
let u4r: FakeRunner;
let warn: ReturnType<typeof vi.spyOn>;
const extra: FakeRunner[] = [];

/** A runner of `s`'s computer, connected with an empty `hello`. */
async function connect(s: Session, label: string): Promise<{ ws: string; r: FakeRunner }> {
  const p = await pairWorkstation(w.t, s, label);
  const r = await FakeRunner.connect(w.baseUrl, p.runnerToken);
  r.hello({ repos: [], runtimes: MOCK_RUNTIME });
  await r.waitFor('welcome');
  await w.t.app.ctx.notifier.flush();
  extra.push(r);
  return { ws: p.workstationId, r };
}

const settle = async (r: FakeRunner) => {
  await r.barrier();
  await w.t.app.ctx.notifier.flush();
};
const status = (vaultId: string) => ({
  vaultId,
  lastPullAt: '2026-12-23T10:00:00.000Z',
  lastPushAt: '2026-12-23T10:01:00.000Z',
});
const item = (key: string) => ({
  kind: 'skill',
  key,
  name: key,
  description: `${key} skill`,
  hash: 'e'.repeat(64),
  source: 'project-repo',
});
const report = (r: FakeRunner, items: Array<ReturnType<typeof item>>) =>
  r.send('capabilities.project.report', { projectId: w.projectId, items, issues: [] });

const count = async (sql: string, params: unknown[] = []) => Number((await q(sql, params))[0]!.n);
const inspectCount = () =>
  count(`SELECT count(*)::int AS n FROM runner_commands WHERE type IN ('recipe.inspect','ci.inspect')`);
const eventCount = () => count('SELECT count(*)::int AS n FROM events');
const capEvents = () =>
  count(`SELECT count(*)::int AS n FROM events WHERE type='ProjectCapabilitiesReported'`);
const vaultRow = (ws: string, vault: string) =>
  q('SELECT * FROM workstation_vaults WHERE workstation_id=$1 AND vault_id=$2', [ws, vault]);
const noticeRows = () =>
  q('SELECT id, status FROM desk_items WHERE subject_key=$1 ORDER BY id', [
    `project_skills_review:${w.projectId}`,
  ]);

/** Everything a refused message must leave alone. */
const snapshot = async () => ({
  vaults: await q('SELECT * FROM workstation_vaults ORDER BY workstation_id, vault_id'),
  inspect: await inspectCount(),
  caps: await capEvents(),
  notices: await noticeRows(),
  events: await eventCount(),
});
const refusals = () =>
  warn.mock.calls
    .map((c: unknown[]) => c[0] as any)
    .filter((o: any) => o && typeof o === 'object' && o.check);

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgA = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
  // a delivery recipe for P: an accepted vault pull queues its inspection, so "nothing queued" means something
  await q(
    `INSERT INTO delivery_recipes (id, org_id, project_id, vault_id, path, status, approved_parsed, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, 'v', 'DELIVERY.md', 'approved', $3, now(), now())`,
    [orgA, w.projectId, JSON.stringify({ environments: [] })],
  );
  const pv = await ok<any>(
    w.t.req('POST', '/api/vaults', {
      cookie: w.owner.cookie,
      body: { kind: 'project', projectId: w.projectId, remoteUrl: 'git@example.test:toy/vault.git' },
    }),
    201,
  );
  vaultP = pv.id;
  const ov = await ok<any>(
    w.t.req('POST', '/api/vaults', {
      cookie: w.owner.cookie,
      body: { kind: 'org', remoteUrl: 'git@example.test:org/vault.git' },
    }),
    201,
  );
  vaultO = ov.id;
  rA = await w.connectRunner();
  extra.push(rA);

  // U2: an organization Member who is not on P
  u2 = await w.t.userSession(uniqueEmail('plain'));
  await w.t.addOrgMember(orgA, u2.id, 'member');
  ({ ws: u2ws, r: u2r } = await connect(u2, 'plain-box'));

  // U3: a former member of P (removed), still an organization Member
  const former = await addMember(w, 'former');
  await w.t.addOrgMember(orgA, former.id, 'member');
  u3 = former;
  u3r = await connectMemberRunner(w, former);
  extra.push(u3r);
  await q(`UPDATE project_members SET status='removed', direct=false WHERE project_id=$1 AND user_id=$2`, [
    w.projectId,
    former.id,
  ]);

  // U4: organization B, with its own project
  u4 = await w.t.userSession(uniqueEmail('other-org'));
  await ok(w.t.req('POST', '/api/projects', { cookie: u4.cookie, body: { key: 'OTB', name: 'Other' } }), 201);
  ({ ws: u4ws, r: u4r } = await connect(u4, 'other-box'));
});

afterAll(async () => {
  for (const r of extra) r.close();
  await w.t.close();
  await closeAdminPool();
});

beforeEach(async () => {
  await q(`DELETE FROM runner_commands WHERE type IN ('recipe.inspect','ci.inspect')`);
  warn = vi.spyOn(w.t.app.ctx.log, 'warn');
  warn.mockClear();
});

describe('vault.status from a computer that may not use the vault writes nothing and queues nothing', () => {
  it("1: another organization's computer is refused for the project vault", async () => {
    const before = await snapshot();
    u4r.send('vault.status', status(vaultP));
    await settle(u4r);
    expect(await snapshot()).toEqual(before);
    expect(refusals()).toEqual([
      { workstationId: u4ws, userId: u4.id, vaultId: vaultP, check: 'not_in_audience' },
    ]);
  });

  it('2: an organization Member who is not on the project is refused', async () => {
    const before = await snapshot();
    u2r.send('vault.status', status(vaultP));
    await settle(u2r);
    expect(await snapshot()).toEqual(before);
    expect(refusals()).toEqual([
      { workstationId: u2ws, userId: u2.id, vaultId: vaultP, check: 'not_in_audience' },
    ]);
  });

  it('3: a former (removed) member of the project is refused', async () => {
    const before = await snapshot();
    u3r.send('vault.status', status(vaultP));
    await settle(u3r);
    expect(await snapshot()).toEqual(before);
    expect(refusals()).toEqual([
      { workstationId: u3.workstationId, userId: u3.id, vaultId: vaultP, check: 'not_in_audience' },
    ]);
  });

  it('4: an organization Member is refused for the organization vault (only Owners and Admins sync it)', async () => {
    const before = await snapshot();
    u2r.send('vault.status', status(vaultO));
    await settle(u2r);
    expect(await snapshot()).toEqual(before);
    expect(refusals()).toEqual([
      { workstationId: u2ws, userId: u2.id, vaultId: vaultO, check: 'not_in_audience' },
    ]);
  });

  it('5: an unknown vault id is refused, and writes and queues nothing', async () => {
    const before = await snapshot();
    const unknown = randomUUID();
    u4r.send('vault.status', status(unknown));
    await settle(u4r);
    expect(await snapshot()).toEqual(before);
    expect(refusals()).toEqual([
      { workstationId: u4ws, userId: u4.id, vaultId: unknown, check: 'unknown_vault' },
    ]);
  });

  it('6: hello.vaults naming a vault the user may not use writes no vault row', async () => {
    const before = await snapshot();
    const p = await pairWorkstation(w.t, u4, 'other-box-hello');
    const r = await FakeRunner.connect(w.baseUrl, p.runnerToken);
    extra.push(r);
    r.send('hello', {
      runnerVersion: '0.0.0-test',
      protocol: 1,
      platform: 'linux',
      hostname: 'fake-host',
      runtimes: MOCK_RUNTIME,
      repos: [],
      vaults: [{ vaultId: vaultP, localPath: '/tmp/secret-vault', clean: true }],
      activeShifts: [],
      outboxPending: 0,
      capabilities: [],
    });
    await r.waitFor('welcome');
    await w.t.app.ctx.notifier.flush();
    expect(await vaultRow(p.workstationId, vaultP)).toHaveLength(0);
    expect(await inspectCount()).toBe(before.inspect);
    expect(refusals()).toEqual([
      { workstationId: p.workstationId, userId: u4.id, vaultId: vaultP, check: 'not_in_audience' },
    ]);
  });
});

describe('vault.status from a computer that may use the vault works as before', () => {
  it('7: the project vault: the row is written and the recipe inspection is queued', async () => {
    expect(await inspectCount()).toBe(0);
    rA.send('vault.status', status(vaultP));
    await settle(rA);
    const [row] = await vaultRow(w.workstationId, vaultP);
    expect(row?.last_pull_at).not.toBeNull();
    expect(await inspectCount()).toBeGreaterThan(0);
    expect(refusals()).toEqual([]);
  });

  it('8: the organization vault: the Owner computer writes the row', async () => {
    rA.send('vault.status', status(vaultO));
    await settle(rA);
    const [row] = await vaultRow(w.workstationId, vaultO);
    expect(row?.last_pull_at).not.toBeNull();
    expect(refusals()).toEqual([]);
  });
});

describe('capabilities.project.report from a computer that may not report for the project stores and notices nothing', () => {
  it("9: another organization's computer is refused", async () => {
    const before = await snapshot();
    report(u4r, [item('from-b')]);
    await settle(u4r);
    expect(await snapshot()).toEqual(before);
    expect(refusals()).toEqual([
      { workstationId: u4ws, userId: u4.id, projectId: w.projectId, check: 'not_org_member' },
    ]);
  });

  it('10: an organization Member who is not on the project is refused', async () => {
    const before = await snapshot();
    report(u2r, [item('from-plain')]);
    await settle(u2r);
    expect(await snapshot()).toEqual(before);
    expect(refusals()).toEqual([
      { workstationId: u2ws, userId: u2.id, projectId: w.projectId, check: 'not_active_member' },
    ]);
  });

  it('11: a removed member who is still an organization Member is refused', async () => {
    const before = await snapshot();
    report(u3r, [item('from-former')]);
    await settle(u3r);
    expect(await snapshot()).toEqual(before);
    expect(refusals()).toEqual([
      { workstationId: u3.workstationId, userId: u3.id, projectId: w.projectId, check: 'not_active_member' },
    ]);
  });
});

describe('capabilities.project.report from an active member works as before', () => {
  it('12: the report is stored and the project-skills notice is raised, then closed by an empty report', async () => {
    const caps = await capEvents();
    expect(await noticeRows()).toHaveLength(0);

    report(rA, [item('repo-skill')]);
    await settle(rA);
    expect(await capEvents()).toBe(caps + 1);
    const open = (await noticeRows()).filter((n: any) => n.status === 'open');
    expect(open).toHaveLength(1);
    expect(refusals()).toEqual([]);

    report(rA, []);
    await settle(rA);
    const after = (await noticeRows()).filter((n: any) => n.status === 'open');
    expect(after).toHaveLength(0);
    expect(refusals()).toEqual([]);
  });
});
