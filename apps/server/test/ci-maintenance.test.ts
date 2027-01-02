import { randomUUID } from 'node:crypto';
import {
  CI_CHECKS_CAPABILITY,
  CI_RUN_CAPABILITY,
  type CiDefinition,
  type CiInspectResult,
  ciFileHash,
  ciFilePath,
  serializeCiDefinition,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { maintenanceContainerScope } from '../src/commands/hygiene.ts';
import { insertMaintenanceAudit } from '../src/commands/runner-telemetry.ts';
import { observeCi } from '../src/delivery/ci-checks.ts';
import {
  MAINTENANCE_CI_RULE,
  maintenanceCiRerun,
  maintenanceReportedOn,
} from '../src/delivery/ci-maintenance.ts';
import { applyCiRunResult } from '../src/delivery/ci-runs.ts';
import { uniqueEmail } from './helpers/app.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld } from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { ok, type Session } from './helpers/world.ts';

/**
 * The organization boundary of the maintenance permission on the server: the container scope answers only this
 * organization's ids on this computer, and a CI re-run runs only for the shift's organization, only with the permission
 * reported on, only when the computer's owner may run CI by hand, and logs its request and its result with the
 * organization.
 */

let d: DeliveryWorld;
let r: FakeRunner;
let orgId: string;
let stranger: Session;
const SHA_HEAD = 'c9'.repeat(20);
const SHA_CARD = 'd4'.repeat(20);

const ctx = () => d.w.t.app.ctx;
const ws = () => d.w.workstationId;
const shiftOf = (org = orgId) => ({ id: randomUUID(), kind: 'devops', org_id: org });
const setOn = async (map: Record<string, boolean> | null) =>
  q(`UPDATE workstations SET safety_state=$2::jsonb WHERE id=$1`, [
    ws(),
    map ? JSON.stringify({ maintenance: map }) : null,
  ]);
const auditRows = async (sessionRef: string) =>
  q(
    `SELECT decision, rule, command, org_id, kind FROM devops_audit WHERE session_ref=$1 AND workstation_id=$2 ORDER BY at, id`,
    [sessionRef, ws()],
  );
const ciCommands = async (commit: string) =>
  (await q(`SELECT id, payload FROM runner_commands WHERE type='ci.run' ORDER BY created_at`)).filter(
    (c: any) => c.payload.commit === commit,
  ) as any[];

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({
    capabilities: ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  });
  await keepOnline(d.w);
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    ws(),
    ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  ]);
  orgId = String((await q('SELECT org_id FROM projects WHERE id=$1', [d.w.projectId]))[0]?.org_id);
  const repoName = (await q('SELECT name FROM project_repos WHERE id=$1', [d.w.repoId]))[0]?.name as string;
  const def: CiDefinition = {
    version: 1,
    repo: repoName,
    jobs: [{ name: 'test', services: [], secrets: [], steps: [{ name: 'Unit tests', run: 'pnpm test' }] }],
  };
  const sha256 = ciFileHash(serializeCiDefinition(def));
  const inspected: CiInspectResult = {
    ok: true,
    vaultCommit: null,
    files: [{ path: ciFilePath(repoName), sha256, definition: def, secret: null }],
  };
  await observeCi(ctx(), d.w.projectId, inspected, ws());
  await ok(
    d.w.t.req('POST', `/api/projects/${d.w.projectId}/ci-checks/${d.w.repoId}/approve`, {
      cookie: d.w.owner.cookie,
      body: { sha256 },
    }),
  );
  vi.spyOn(ctx().services.commitProbe, 'probe').mockImplementation(async (_ws, req) => ({
    kind: 'commit',
    sha: req.sha ?? SHA_HEAD,
    shortSha: (req.sha ?? SHA_HEAD).slice(0, 7),
    subject: null,
    author: null,
    committedAt: null,
    ...(req.submodules ? { submodules: [] } : {}),
  }));
  // a second organization this computer also serves (a user's own organization has the user's id)
  stranger = await d.w.t.userSession(uniqueEmail('mnt-ci-other'));
  await q(
    `INSERT INTO workstation_org_serving (workstation_id, org_id, serving, set_at) VALUES ($1,$2,true,now())
     ON CONFLICT (workstation_id, org_id) DO UPDATE SET serving=true`,
    [ws(), stranger.id],
  );
  await q(
    `INSERT INTO workstation_org_serving (workstation_id, org_id, serving, set_at) VALUES ($1,$2,true,now())
     ON CONFLICT (workstation_id, org_id) DO UPDATE SET serving=true`,
    [ws(), orgId],
  );
});
afterAll(async () => {
  vi.restoreAllMocks();
  r.close();
  await d.w.t.close();
  await closeAdminPool();
});

describe('maintenance.container_scope', () => {
  it("answers only this organization's requests and environments on this computer", async () => {
    const card = await d.w.card();
    const mine = randomUUID();
    const reqMine = randomUUID();
    await q(
      `INSERT INTO run_environments (id, org_id, workstation_id, project_id, card_id, purpose, state, devops_request_id,
                                     branch_key, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'test', 'stopped', $6, $7, now(), now())`,
      [mine, orgId, ws(), d.w.projectId, card.id, reqMine, mine],
    );
    const unknownEnv = randomUUID();
    const unknownReq = randomUUID();
    const got = await maintenanceContainerScope(ctx().pool, ws(), orgId, {
      envIds: [mine, unknownEnv, 'not-a-uuid', mine.toUpperCase()],
      requestIds: [unknownReq, 42],
    });
    expect(got.envs).toEqual([mine]);
    expect(got.requests).toEqual([]);
    // the same ids asked for another organization, or from another computer: nothing
    expect(await maintenanceContainerScope(ctx().pool, ws(), stranger.id, { envIds: [mine] })).toEqual({
      requests: [],
      envs: [],
    });
    expect(await maintenanceContainerScope(ctx().pool, randomUUID(), orgId, { envIds: [mine] })).toEqual({
      requests: [],
      envs: [],
    });
    expect(await maintenanceContainerScope(ctx().pool, ws(), orgId, undefined)).toEqual({
      requests: [],
      envs: [],
    });
  });
});

describe('maintenanceReportedOn', () => {
  it('is on only for the organization the computer reported on and serves', async () => {
    await setOn({ [orgId]: true, [stranger.id]: false });
    expect(await maintenanceReportedOn(ctx().pool, ws(), orgId)).toBe(true);
    expect(await maintenanceReportedOn(ctx().pool, ws(), stranger.id)).toBe(false);
    expect(await maintenanceReportedOn(ctx().pool, ws(), randomUUID())).toBe(false);
    await setOn(null);
    expect(await maintenanceReportedOn(ctx().pool, ws(), orgId)).toBe(false);
  });
});

describe('insertMaintenanceAudit', () => {
  it('stores the organization only when the computer serves it', async () => {
    const ref = randomUUID();
    await insertMaintenanceAudit(ctx().pool, {
      workstationId: ws(),
      orgId,
      sessionRef: ref,
      decision: 'allowed',
      rule: MAINTENANCE_CI_RULE,
      command: 'served',
    });
    await insertMaintenanceAudit(ctx().pool, {
      workstationId: ws(),
      orgId: randomUUID(),
      sessionRef: ref,
      decision: 'refused',
      rule: MAINTENANCE_CI_RULE,
      command: 'not served',
    });
    const rows = await auditRows(ref);
    expect(rows.map((x) => [x.kind, x.command, x.org_id])).toEqual([
      ['maintenance', 'served', orgId],
      ['maintenance', 'not served', null],
    ]);
  });
});

describe('maintenance.ci_rerun', () => {
  it('only a DevOps shift of an organization may ask', async () => {
    expect(
      await maintenanceCiRerun(ctx(), ws(), { id: randomUUID(), kind: 'build', org_id: orgId }, {}),
    ).toEqual([false, undefined, 'only a DevOps shift asks this']);
  });

  it('with the permission off: refused, nothing run, one refused log row with the organization', async () => {
    await setOn({ [orgId]: false });
    const card = await d.w.card();
    const s = shiftOf();
    const before = (await q(`SELECT count(*)::int AS n FROM ci_runs`))[0]?.n;
    const a = await maintenanceCiRerun(ctx(), ws(), s, { target: 'card', card: card.ref });
    expect(a[0]).toBe(false);
    expect(a[2]).toBe('the maintenance permission is off for this organization on this computer');
    expect((await q(`SELECT count(*)::int AS n FROM ci_runs`))[0]?.n).toBe(before);
    const rows = await auditRows(s.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: 'refused', kind: 'maintenance', org_id: orgId });
  });

  it("another organization's card or project is not found from this organization's shift", async () => {
    await setOn({ [orgId]: true, [stranger.id]: true });
    const card = await d.w.card();
    const key = String((await q('SELECT key FROM projects WHERE id=$1', [d.w.projectId]))[0]?.key);
    const s = shiftOf(stranger.id);
    const a = await maintenanceCiRerun(ctx(), ws(), s, { target: 'card', card: card.ref });
    expect(a).toEqual([false, undefined, `${card.ref} was not found`]);
    const b = await maintenanceCiRerun(ctx(), ws(), s, { target: 'repo', repo: 'toy', project: key });
    expect(b).toEqual([false, undefined, `project ${key} was not found`]);
    const rows = await auditRows(s.id);
    expect(rows.map((x) => [x.decision, x.org_id])).toEqual([
      ['refused', stranger.id],
      ['refused', stranger.id],
    ]);
  });

  it("refused when the computer's owner cannot run CI in the project", async () => {
    await setOn({ [orgId]: true });
    const card = await d.w.card();
    await q(`UPDATE cards SET head_sha=$2 WHERE id=$1`, [card.id, SHA_CARD]);
    await q(`UPDATE workstations SET user_id=$2 WHERE id=$1`, [ws(), stranger.id]);
    try {
      const s = shiftOf();
      const a = await maintenanceCiRerun(ctx(), ws(), s, { target: 'card', card: card.ref });
      expect(a[0]).toBe(false);
      expect(a[2]).toBe("the computer's owner cannot run CI in this project");
      expect(await ciCommands(SHA_CARD)).toHaveLength(0);
      expect((await auditRows(s.id))[0]).toMatchObject({ decision: 'refused', org_id: orgId });
    } finally {
      await q(`UPDATE workstations SET user_id=$2 WHERE id=$1`, [ws(), d.w.owner.id]);
    }
  });

  it('a card with no repository or branch yet is refused with a plain reason', async () => {
    await setOn({ [orgId]: true });
    const card = await d.w.card();
    await q(`UPDATE cards SET repo_id=NULL, branch_name=NULL, head_sha=NULL WHERE id=$1`, [card.id]);
    const a = await maintenanceCiRerun(ctx(), ws(), shiftOf(), { target: 'card', card: card.ref });
    expect(a[0]).toBe(false);
    expect(a[2]).toContain(`${card.ref} has no repository or branch to check yet`);
  });

  it("re-runs a normal card's CI at its handed-off commit; the result comes as a normal CI result and is logged", async () => {
    await setOn({ [orgId]: true });
    const card = await d.w.card();
    await q(`UPDATE cards SET repo_id=$2, branch_name='feature/x', head_sha=$3 WHERE id=$1`, [
      card.id,
      d.w.repoId,
      SHA_CARD,
    ]);
    const s = shiftOf();
    const a = await maintenanceCiRerun(ctx(), ws(), s, { target: 'card', card: card.ref });
    expect(a[0]).toBe(true);
    expect((a[1] as { answer: string }).answer).toBe('started');
    const cmd = (await ciCommands(SHA_CARD)).at(-1);
    expect(cmd).toBeDefined();
    const run = (
      await q(`SELECT id, status, trigger, requested_via FROM ci_runs WHERE id=$1`, [cmd.payload.runId])
    )[0];
    expect(run).toMatchObject({ status: 'running', trigger: 'manual' });
    expect(String(run?.requested_via)).toBe(`maintenance:${ws()}:${s.id}:${orgId}`);
    let rows = await auditRows(s.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: 'allowed', org_id: orgId, rule: MAINTENANCE_CI_RULE });
    expect(rows[0]?.command).toContain(`at ${SHA_CARD.slice(0, 7)}: started run`);

    // the result only through the normal CI path
    await applyCiRunResult(ctx(), ws(), cmd.id, cmd.payload, true, {
      runId: cmd.payload.runId,
      outcome: 'passed',
      error: null,
      commit: cmd.payload.commit,
      sha256: cmd.payload.sha256,
      jobs: [
        {
          name: 'test',
          status: 'passed',
          durationMs: 10,
          summary: 'ok',
          failingStep: null,
          steps: [{ name: 'Unit tests', status: 'passed', exitCode: 0, durationMs: 10 }],
          logTail: [],
          logPath: '/tmp/x.log',
          services: [],
          secrets: [],
        },
      ],
      durationMs: 10,
    });
    expect((await q(`SELECT status FROM ci_runs WHERE id=$1`, [cmd.payload.runId]))[0]?.status).toBe(
      'passed',
    );
    rows = await auditRows(s.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ decision: 'allowed', org_id: orgId, kind: 'maintenance' });
    expect(rows[1]?.command).toContain(`at ${SHA_CARD.slice(0, 7)}: passed (1 job)`);
  });

  it('a card with a branch and no handed-off commit runs the head of that branch', async () => {
    await setOn({ [orgId]: true });
    const card = await d.w.card();
    await q(`UPDATE cards SET repo_id=$2, branch_name='feature/y', head_sha=NULL WHERE id=$1`, [
      card.id,
      d.w.repoId,
    ]);
    const probe = vi.mocked(ctx().services.commitProbe.probe);
    probe.mockClear();
    const a = await maintenanceCiRerun(ctx(), ws(), shiftOf(), { target: 'card', card: card.ref });
    expect(a[0]).toBe(true);
    expect(probe.mock.calls.some(([, req]) => req.branch === 'feature/y')).toBe(true);
  });
});
