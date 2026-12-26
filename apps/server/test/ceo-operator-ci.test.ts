import {
  type CeoPolicy,
  CI_CHECKS_CAPABILITY,
  CI_RUN_CAPABILITY,
  type CiDefinition,
  type CiInspectResult,
  type CiJobResult,
  ciFileHash,
  ciFilePath,
  involvementPreset,
  serializeCiDefinition,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { observeCi } from '../src/delivery/ci-checks.ts';
import { applyCiRunResult } from '../src/delivery/ci-runs.ts';
import { requestDeployRun } from '../src/delivery/runs.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld, P5_RECIPE_YAML, parseFixture } from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { ok } from './helpers/world.ts';

/**
 * The operator loop (GWP-420) on a failing CI streak: one fix card per streak that names the failing commit, none on a
 * second pass, nothing asked of the owner, and nothing done at Hands-on.
 */
let d: DeliveryWorld;
let r: FakeRunner;
let repoName: string;
const SHA_A = 'a7'.repeat(20);
const SHA_B = 'b8'.repeat(20);

const RECIPE = P5_RECIPE_YAML.replace(
  /releasedBy: auto\n {4}gate: none/,
  'releasedBy: auto\n    gate:\n      requires:\n        - { checksPassed: ci, sameCommit: true }',
).replace('trigger: after_merge', 'trigger: on_request');

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({
    capabilities: ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  });
  await appoint(d.w, 'Ada Prime');
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    d.w.workstationId,
    ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  ]);
  const o = await d.observe(parseFixture(RECIPE));
  await ok(d.approve(o.hash));
  await ok(
    d.w.t.req('PUT', `/api/projects/${d.w.projectId}/delivery/mode`, {
      cookie: d.w.owner.cookie,
      body: { mode: 'recipe' },
    }),
  );
  repoName = (await q('SELECT name FROM project_repos WHERE id=$1', [d.w.repoId]))[0]!.name as string;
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
  await observeCi(ctx(), d.w.projectId, inspected, d.w.workstationId);
  await ok(
    d.w.t.req('POST', `/api/projects/${d.w.projectId}/ci-checks/${d.w.repoId}/approve`, {
      cookie: d.w.owner.cookie,
      body: { sha256 },
    }),
  );
  vi.spyOn(ctx().services.commitProbe, 'probe').mockImplementation(async (_ws, req) => ({
    kind: 'commit',
    sha: req.sha ?? SHA_A,
    shortSha: (req.sha ?? SHA_A).slice(0, 7),
    subject: null,
    author: null,
    committedAt: null,
    ...(req.submodules ? { submodules: [] } : {}),
  }));
});
afterAll(async () => {
  vi.restoreAllMocks();
  r.close();
  await d.w.t.close();
  await closeAdminPool();
});

const ctx = () => d.w.t.app.ctx;
const deploy = (commit: string) =>
  requestDeployRun(ctx(), {
    projectId: d.w.projectId,
    env: 'local',
    commit,
    trigger: 'request',
    requester: { kind: 'owner', id: d.w.owner.id, name: 'Owner', provenance: 'session' },
  });

const job = (status: 'passed' | 'failed'): CiJobResult => ({
  name: 'test',
  status,
  durationMs: 1500,
  summary: status,
  failingStep: status === 'failed' ? { index: 0, name: 'Unit tests', command: 'pnpm test' } : null,
  steps: [{ name: 'Unit tests', status, exitCode: status === 'passed' ? 0 : 1, durationMs: 1500 }],
  logTail: ['FAIL src/a.test.ts'],
  logPath: '/tmp/x.log',
  services: [],
  secrets: [],
});

async function finishFailed(commit: string) {
  const cmd = (await q(`SELECT id, payload FROM runner_commands WHERE type='ci.run' ORDER BY created_at`))
    .filter((c: any) => c.payload.commit === commit)
    .at(-1) as any;
  expect(cmd).toBeDefined();
  await applyCiRunResult(ctx(), d.w.workstationId, cmd.id, cmd.payload, true, {
    runId: cmd.payload.runId,
    outcome: 'failed',
    error: null,
    commit: cmd.payload.commit,
    sha256: cmd.payload.sha256,
    jobs: [job('failed')],
    durationMs: 2000,
  });
}

const setLevel = async (level: 'hands_on' | 'check_ins' | 'hands_off') => {
  const cur = (await ok<any>(d.w.t.req('GET', '/api/ceo/policy', { cookie: d.w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    d.w.t.req('PUT', '/api/ceo/policy', {
      cookie: d.w.owner.cookie,
      body: {
        policy: { ...cur, involvement: involvementPreset(level) },
        confirmDelegation: true,
        confirmInvolvement: true,
      },
    }),
  );
};
const pass = async () => {
  d.w.t.clock.advance(6 * 60_000);
  await ctx().services.signals.run();
};
const logRows = () =>
  q(`SELECT * FROM ceo_operator_log WHERE org_id=$1 AND kind='ci_red'`, [d.w.owner.id]) as Promise<any[]>;
const fixCards = async () =>
  (await q(`SELECT payload FROM events WHERE type='CiFixCardsCreated' AND project_id=$1`, [
    d.w.projectId,
  ])) as any[];

describe('the operator loop on a failing CI streak', () => {
  it('at Hands-on it only reports: no fix card', async () => {
    await setLevel('hands_on');
    await deploy(SHA_A);
    await finishFailed(SHA_A);
    await pass();
    expect(await fixCards()).toHaveLength(0);
    expect((await logRows())[0]?.outcome).toBe('reported');
  });

  it('at Check-ins it files exactly one fix card that names the failing commit, asks the owner nothing, and not again', async () => {
    await setLevel('check_ins');
    await pass();
    await pass();
    const made = await fixCards();
    expect(made).toHaveLength(1);
    const [card] = made[0].payload.cards as Array<{ cardId: string }>;
    const text = JSON.stringify((await q('SELECT * FROM cards WHERE id=$1', [card?.cardId]))[0]);
    expect(text).toContain(SHA_A.slice(0, 7));
    const rows = await logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'acted', subject_kind: 'card', subject_id: card?.cardId });
    expect(
      (
        await q(
          `SELECT count(*)::int AS n FROM desk_items WHERE org_id=$1 AND kind='question' AND status='open'`,
          [d.w.owner.id],
        )
      )[0]?.n,
    ).toBe(0);
  });

  it('a further failing commit of the same streak files no second card', async () => {
    await deploy(SHA_B);
    await finishFailed(SHA_B);
    await pass();
    expect(await fixCards()).toHaveLength(1);
  });

  it('a CI alert raised again and held for Ada while the fix card is open is acknowledged, once', async () => {
    const open = async () =>
      (await q(
        `SELECT * FROM desk_items WHERE project_id=$1 AND status='open' AND subject_key LIKE 'ci_blocked:%'`,
        [d.w.projectId],
      )) as any[];
    const [alert] = await open();
    expect(alert).toBeTruthy();
    // the owner's level held the fresh alert for Ada (GWP-416 hold); Ada is reachable, so the hold stays hers
    await q(`UPDATE desk_items SET held_for='ceo', triage='pending', triage_deadline=$2 WHERE id=$1`, [
      alert.id,
      new Date(d.w.t.clock.now().getTime() + 2 * 3_600_000),
    ]);
    d.w.t.clock.advance(6 * 60_000);
    await keepOnline(d.w);
    await ctx().services.signals.run();
    const after = (await q('SELECT status FROM desk_items WHERE id=$1', [alert.id]))[0] as any;
    expect(after.status).not.toBe('open');
    const acked = (await logRows()).filter((x) => String(x.key).includes(`:alert:${alert.id}`));
    expect(acked).toHaveLength(1);
    expect(acked[0].outcome).toBe('acted');
    expect(await fixCards()).toHaveLength(1);
  });
});
