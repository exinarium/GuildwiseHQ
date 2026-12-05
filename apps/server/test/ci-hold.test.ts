import {
  CI_CHECKS_CAPABILITY,
  CI_RUN_CAPABILITY,
  type CiDefinition,
  type CiHoldRepo,
  type CiInspectResult,
  type CiJobResult,
  ciFileHash,
  ciFilePath,
  serializeCiDefinition,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { observeCi } from '../src/delivery/ci-checks.ts';
import { CI_PASSES_AGAIN, carryRefused, ciHoldText, ciSnapshot } from '../src/delivery/ci-gate.ts';
import { applyCiRunResult } from '../src/delivery/ci-runs.ts';
import { releaseQueue } from '../src/delivery/queries.ts';
import { withCiGateLint } from '../src/delivery/recipes.ts';
import { requestDeployRun } from '../src/delivery/runs.ts';
import { deliveryPass, resetCiHoldSweep, sweepCiHolds } from '../src/delivery/triggers.ts';
import { loadReleaseReadiness } from '../src/release/docs-prep-auto.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld, P5_RECIPE_YAML, parseFixture } from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { ok } from './helpers/world.ts';

/**
 * The CI gate in a deploy: a run to an environment whose gate requires `ci` waits for CI (`waiting_ci`), asks for the
 * runs, is blocked with ONE Desk item while CI fails, and deploys the same commit by itself once CI passes.
 */
let d: DeliveryWorld;
let r: FakeRunner;
let repoName: string;
const SHA_A = 'a1'.repeat(20);
const SHA_B = 'b2'.repeat(20);
const SHA_C = 'c3'.repeat(20);
const SHA_D = 'd4'.repeat(20);
const SHA_E = 'e5'.repeat(20);
const SHA_F = 'f6'.repeat(20);
/** The working-branch tip the workstation answers when no commit is asked. */
let tip = SHA_A;

const RECIPE = P5_RECIPE_YAML.replace(
  /releasedBy: auto\n {4}gate: none/,
  'releasedBy: auto\n    gate:\n      requires:\n        - { checksPassed: ci, sameCommit: true }',
  // deployed on request here, so a merge re-checks a held tip (an after_merge environment asks again by itself)
).replace('trigger: after_merge', 'trigger: on_request');

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({
    capabilities: ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  });
  await keepOnline(d.w);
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
  const text = serializeCiDefinition(def);
  const sha256 = ciFileHash(text);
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
  // the workstation reads the commit (and the submodules it pins: none here)
  vi.spyOn(ctx().services.commitProbe, 'probe').mockImplementation(async (_ws, req) => ({
    kind: 'commit',
    sha: req.sha ?? tip,
    shortSha: (req.sha ?? tip).slice(0, 7),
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
const owner = () => ({ kind: 'owner', id: d.w.owner.id, name: 'Owner', provenance: 'session' }) as const;
const deploy = (commit: string) =>
  requestDeployRun(ctx(), {
    projectId: d.w.projectId,
    env: 'local',
    commit,
    trigger: 'request',
    requester: owner(),
  });

const ciCommands = async (commit: string) =>
  (await q(`SELECT id, payload FROM runner_commands WHERE type='ci.run' ORDER BY created_at`)).filter(
    (c: any) => c.payload.commit === commit,
  ) as any[];
const deployCommands = async (commit: string) =>
  (await q(`SELECT id, payload FROM runner_commands WHERE type='deploy.exec'`)).filter(
    (c: any) => c.payload.commit === commit,
  );
const deskItems = () =>
  q(
    `SELECT id, status, title, body, data, resolution_note FROM desk_items WHERE subject_key=$1 ORDER BY created_at`,
    [`ci_blocked:${d.w.projectId}:local`],
  ).catch(() =>
    q(`SELECT id, status, title, body, data FROM desk_items WHERE subject_key=$1 ORDER BY created_at`, [
      `ci_blocked:${d.w.projectId}:local`,
    ]),
  ) as Promise<any[]>;

const job = (status: 'passed' | 'failed'): CiJobResult => ({
  name: 'test',
  status,
  durationMs: 1500,
  summary: status === 'passed' ? 'passed' : 'step 1 "Unit tests" failed (exit 1)',
  failingStep: status === 'failed' ? { index: 0, name: 'Unit tests', command: 'pnpm test' } : null,
  steps: [{ name: 'Unit tests', status, exitCode: status === 'passed' ? 0 : 1, durationMs: 1500 }],
  logTail: ['FAIL src/a.test.ts', 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  logPath: '/home/someone/.logs/ci/x/0-test.log',
  services: [],
  secrets: [],
});

async function finish(commit: string, outcome: 'passed' | 'failed') {
  const [cmd] = await ciCommands(commit);
  expect(cmd).toBeDefined();
  await applyCiRunResult(ctx(), d.w.workstationId, cmd.id, cmd.payload, true, {
    runId: cmd.payload.runId,
    outcome,
    error: null,
    commit: cmd.payload.commit,
    sha256: cmd.payload.sha256,
    jobs: [job(outcome)],
    durationMs: 2000,
  });
}

const runOf = async (id: string) =>
  (await q('SELECT status, commit, ci_state, ci FROM deploy_runs WHERE id=$1', [id]))[0] as any;

describe('a deploy held by the CI gate', () => {
  let firstRun: string;

  it('waits for CI instead of being refused, and asks for one run of the exact commit', async () => {
    const res = await deploy(SHA_A);
    expect(res.runs[0]).toMatchObject({ status: 'waiting_ci' });
    firstRun = res.runs[0]!.runId;
    expect(await runOf(firstRun)).toMatchObject({ status: 'waiting_ci', commit: SHA_A, ci_state: 'pending' });
    const cmds = await ciCommands(SHA_A);
    expect(cmds).toHaveLength(1);
    expect(cmds[0].payload).toMatchObject({ commit: SHA_A });
    const runs = await q('SELECT trigger, requested_by FROM ci_runs WHERE commit=$1', [SHA_A]);
    expect(runs).toEqual([expect.objectContaining({ trigger: 'auto' })]);
    expect(await deployCommands(SHA_A)).toHaveLength(0);
    expect(await deskItems()).toHaveLength(0);
  });

  it('a failing run blocks it with one Desk item naming the repository, its job, step and masked log', async () => {
    await finish(SHA_A, 'failed');
    expect(await runOf(firstRun)).toMatchObject({ status: 'waiting_ci', ci_state: 'failing' });
    const items = await deskItems();
    expect(items).toHaveLength(1);
    expect(items[0].status).toBe('open');
    expect(items[0].title).toContain(`is blocked: CI fails in ${repoName} on ${SHA_A.slice(0, 7)}`);
    expect(items[0].body).toContain('Failing step: Unit tests');
    expect(items[0].body).toContain('FAIL src/a.test.ts');
    expect(items[0].body).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(items[0].body).not.toContain('.logs/ci');
    expect(items[0].body).toContain('/environments#ci-');
    expect(await deployCommands(SHA_A)).toHaveLength(0);
  });

  it('a further failing commit updates the same Desk item: never a second one', async () => {
    const res = await deploy(SHA_B);
    expect(res.runs[0]).toMatchObject({ status: 'waiting_ci' });
    expect((await runOf(firstRun)).status).toBe('cancelled');
    await finish(SHA_B, 'failed');
    const items = await deskItems();
    expect(items).toHaveLength(1);
    expect(items[0].status).toBe('open');
    expect(items[0].title).toContain(SHA_B.slice(0, 7));
  });

  it('a re-check of a failing hold with nothing changed appends no event (jsonb key order is not a change)', async () => {
    const [held] = await q(`SELECT id FROM deploy_runs WHERE project_id=$1 AND status='waiting_ci'`, [
      d.w.projectId,
    ]);
    const [item] = (await deskItems()).filter((i) => i.status === 'open');
    const counts = async () => ({
      waiting: (
        await q(
          `SELECT count(*)::int AS n FROM events WHERE type='DeployRunCiWaiting' AND payload->>'runId'=$1`,
          [(held as any).id],
        )
      )[0]!.n,
      updated: (
        await q(
          `SELECT count(*)::int AS n FROM events WHERE type='DeskItemUpdated' AND payload->>'deskItemId'=$1`,
          [item.id],
        )
      )[0]!.n,
    });
    const before = await counts();
    expect(before.waiting).toBeGreaterThan(0);
    resetCiHoldSweep();
    await sweepCiHolds(ctx());
    resetCiHoldSweep();
    await sweepCiHolds(ctx());
    expect(await counts()).toEqual(before);
    expect((await runOf((held as any).id)).status).toBe('waiting_ci');
  });

  it('a commit that passes deploys by itself (the same commit) and the item closes with "CI passes again"', async () => {
    const res = await deploy(SHA_C);
    const id = res.runs[0]!.runId;
    expect(res.runs[0]).toMatchObject({ status: 'waiting_ci' });
    await finish(SHA_C, 'passed');
    expect(await runOf(id)).toMatchObject({ status: 'queued', commit: SHA_C });
    expect(await deployCommands(SHA_C)).toHaveLength(1);
    const items = await deskItems();
    expect(items).toHaveLength(1);
    expect(items[0].status).not.toBe('open');
    const resolved = await q(
      `SELECT payload FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`,
      [items[0].id],
    ).catch(() => []);
    if (resolved.length) expect((resolved[0] as any).payload.note).toBe(CI_PASSES_AGAIN);
  });

  it('an unchanged commit keeps its earlier result: a new request for it asks for no new run', async () => {
    await q(
      `UPDATE deploy_runs SET status='succeeded', finished_at=now() WHERE project_id=$1 AND status='queued'`,
      [d.w.projectId],
    );
    const before = (await ciCommands(SHA_C)).length;
    const res = await deploy(SHA_C);
    expect(res.runs[0]).toMatchObject({ status: 'queued' });
    expect((await ciCommands(SHA_C)).length).toBe(before);
  });
});

describe('other readers of a CI-gated environment', () => {
  const lastRun = async (commit: string) =>
    (
      await q(
        `SELECT id, status FROM deploy_runs WHERE project_id=$1 AND commit=$2 ORDER BY created_at DESC LIMIT 1`,
        [d.w.projectId, commit],
      )
    )[0] as any;

  it('the release queue says the gate holds once CI passed on that commit, and not while it fails', async () => {
    await q(
      `UPDATE deploy_runs SET status='succeeded', finished_at=now() WHERE project_id=$1 AND status='queued'`,
      [d.w.projectId],
    );
    const passed = await lastRun(SHA_C);
    const failed = await lastRun(SHA_B);
    await q(`UPDATE deploy_runs SET status='waiting_release', waiting_for='owner' WHERE id=$1`, [passed.id]);
    try {
      let queue = (await releaseQueue(ctx(), d.orgId)).filter((g) => g.projectId === d.w.projectId);
      expect(queue).toEqual([
        expect.objectContaining({ commit: SHA_C, gateNow: { satisfied: true, missing: [] } }),
      ]);
      await q(`UPDATE deploy_runs SET status=$2 WHERE id=$1`, [passed.id, passed.status]);
      await q(`UPDATE deploy_runs SET status='waiting_release', waiting_for='owner' WHERE id=$1`, [
        failed.id,
      ]);
      queue = (await releaseQueue(ctx(), d.orgId)).filter((g) => g.projectId === d.w.projectId);
      expect(queue).toHaveLength(1);
      expect(queue[0]!.gateNow.satisfied).toBe(false);
      expect(queue[0]!.gateNow.missing.join(' ')).not.toContain('not known');
    } finally {
      await q(`UPDATE deploy_runs SET status=$2 WHERE id=$1`, [passed.id, passed.status]);
      await q(`UPDATE deploy_runs SET status=$2 WHERE id=$1`, [failed.id, failed.status]);
    }
  });

  it('release readiness counts the test site gate as met when CI passed on the deployed head', async () => {
    const setHead = (sha: string) =>
      q(
        `INSERT INTO repo_release_facts (project_repo_id, request_id, trigger, state, head_sha, facts, requested_at, updated_at)
         VALUES ($1, gen_random_uuid(), 'manual', 'ready', $2, '{"commits":[]}'::jsonb, now(), now())
         ON CONFLICT (project_repo_id) DO UPDATE SET state='ready', head_sha=$2, requested_at=now(), updated_at=now()`,
        [d.w.repoId, sha],
      );
    const project = async () => (await q('SELECT * FROM projects WHERE id=$1', [d.w.projectId]))[0] as any;
    // a test site is an environment updated after each merge: the same CI gate, deployed after_merge here
    const asTestSite = await d.observe(
      parseFixture(RECIPE.replace('trigger: on_request', 'trigger: after_merge')),
      {
        salt: 'test-site',
      },
    );
    await ok(d.approve(asTestSite.hash));
    try {
      await setHead(SHA_C); // CI passed on it, and it is what runs on local
      let r = await loadReleaseReadiness(ctx().pool, await project(), ctx().clock.now());
      let local = r.repos.find((x) => x.repoId === d.w.repoId);
      expect(local?.state).not.toBe('not_checked');
      // the test site is fine; at most the live site may still wait
      expect(local?.reason ?? '').not.toContain('gate not met');
      expect(local?.state === 'ready' || local?.env !== 'local').toBe(true);
      // a head whose CI failed (deployed there for this check) is held at the test site's gate
      const failed = await lastRun(SHA_B);
      await q(`UPDATE deploy_runs SET status='succeeded', finished_at=now(), created_at=now() WHERE id=$1`, [
        failed.id,
      ]);
      await setHead(SHA_B);
      r = await loadReleaseReadiness(ctx().pool, await project(), ctx().clock.now());
      local = r.repos.find((x) => x.repoId === d.w.repoId);
      expect(local).toMatchObject({ state: 'not_ready', env: 'local' });
      expect(local?.reason).toContain('gate not met');
      expect(local?.reason).not.toContain('not known');
      await q(`UPDATE deploy_runs SET status='cancelled' WHERE id=$1`, [failed.id]);
    } finally {
      await q(`DELETE FROM repo_release_facts WHERE project_repo_id=$1`, [d.w.repoId]);
      const back = await d.observe(parseFixture(RECIPE), { salt: 'back' });
      await ok(d.approve(back.hash));
    }
  });
});

describe('re-checks of a held deploy', () => {
  let held: string;

  it('a deploy on request that holds the working-branch tip re-checks the new tip after a merge', async () => {
    await q(
      `UPDATE deploy_runs SET status='succeeded', finished_at=now() WHERE project_id=$1 AND status='queued'`,
      [d.w.projectId],
    );
    tip = SHA_A; // failed earlier: the hold is failing at once
    const res = await requestDeployRun(ctx(), {
      projectId: d.w.projectId,
      env: 'local',
      commit: null,
      trigger: 'request',
      requester: owner(),
    });
    expect(res.runs[0]).toMatchObject({ status: 'waiting_ci' });
    const first = res.runs[0]!.runId;
    expect((await q('SELECT commit_source, commit FROM deploy_runs WHERE id=$1', [first]))[0]).toMatchObject({
      commit_source: 'working-branch',
      commit: SHA_A,
    });
    tip = SHA_D;
    await q(
      `INSERT INTO deploy_trigger_queue (project_id, trigger, commit, due_at, created_at)
       VALUES ($1,'ci_recheck',NULL,now() - interval '1 minute',now())`,
      [d.w.projectId],
    );
    await deliveryPass(ctx());
    expect((await runOf(first)).status).toBe('cancelled');
    const open = await q(
      `SELECT id, commit, status FROM deploy_runs WHERE project_id=$1 AND status='waiting_ci'`,
      [d.w.projectId],
    );
    expect(open).toEqual([expect.objectContaining({ commit: SHA_D })]);
    held = (open[0] as any).id;
    expect(await ciCommands(SHA_D)).toHaveLength(1);
    // the streak goes on: still the one Desk item
    expect((await deskItems()).filter((i) => i.status === 'open').length).toBeLessThanOrEqual(1);
  });

  it('the safety pass asks for a run that was never created, at most once a minute per project', async () => {
    const drop = async () => {
      await q(`DELETE FROM ci_runs WHERE commit=$1`, [SHA_D]);
      await q(`DELETE FROM runner_commands WHERE type='ci.run' AND payload->>'commit'=$1`, [SHA_D]);
    };
    await drop();
    resetCiHoldSweep();
    await sweepCiHolds(ctx());
    expect(await ciCommands(SHA_D)).toHaveLength(1);
    expect((await runOf(held)).status).toBe('waiting_ci');
    await drop();
    await sweepCiHolds(ctx());
    expect(await ciCommands(SHA_D)).toHaveLength(0);
  });

  it('a held run replaced by a request on a commit that already passed closes the item with "CI passes again"', async () => {
    const before = (await deskItems()).filter((i) => i.status === 'open');
    expect(before).toHaveLength(1); // the streak that began with the failing working-branch tip
    const res = await deploy(SHA_C); // passed earlier
    expect(res.runs[0]).toMatchObject({ status: 'queued' });
    expect((await runOf(held)).status).toBe('cancelled');
    const items = await deskItems();
    expect(items.filter((i) => i.status === 'open')).toHaveLength(0);
    const resolved = await q(
      `SELECT payload FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`,
      [before[0].id],
    );
    expect(resolved).toHaveLength(1);
    expect((resolved[0] as any).payload.note).toBe(CI_PASSES_AGAIN);
    await q(
      `UPDATE deploy_runs SET status='succeeded', finished_at=now() WHERE project_id=$1 AND status='queued'`,
      [d.w.projectId],
    );
  });

  it('the re-check settles an open item whose hold is gone', async () => {
    // an item left open with no run waiting (a hold replaced before this was handled)
    const prev = (await deskItems()).at(-1);
    await q(`UPDATE desk_items SET status='open' WHERE id=$1`, [prev.id]);
    resetCiHoldSweep();
    await sweepCiHolds(ctx());
    expect((await deskItems()).filter((i) => i.status === 'open')).toHaveLength(0);
  });

  it('with no workstation that can run CI, a re-check of the refused hold appends nothing; a CI workstation then takes it', async () => {
    const caps = ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY];
    const setCaps = (c: string[]) =>
      q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
        d.w.workstationId,
        c,
      ]);
    await setCaps(caps.filter((c) => c !== CI_RUN_CAPABILITY));
    try {
      const res = await deploy(SHA_F);
      expect(res.runs[0]).toMatchObject({ status: 'waiting_ci' });
      const id = res.runs[0]!.runId;
      const stored = await runOf(id);
      expect(stored.ci_state).toBe('failing');
      expect(stored.ci.repos[0]).toMatchObject({ commit: SHA_F, state: 'refused' });
      const waiting = async () =>
        (
          await q(
            `SELECT count(*)::int AS n FROM events WHERE type='DeployRunCiWaiting' AND payload->>'runId'=$1`,
            [id],
          )
        )[0]!.n;
      const before = await waiting();
      resetCiHoldSweep();
      await sweepCiHolds(ctx());
      resetCiHoldSweep();
      await sweepCiHolds(ctx());
      expect(await waiting()).toBe(before);
      expect(await runOf(id)).toMatchObject({ status: 'waiting_ci', ci_state: 'failing' });
      expect(await ciCommands(SHA_F)).toHaveLength(0);

      // a workstation that can run CI appears: the next re-check starts the run and the hold is pending again
      await setCaps(caps);
      resetCiHoldSweep();
      await sweepCiHolds(ctx());
      expect(await ciCommands(SHA_F)).toHaveLength(1);
      const after = await runOf(id);
      expect(after).toMatchObject({ status: 'waiting_ci', ci_state: 'pending' });
      expect(after.ci.repos[0]).toMatchObject({ commit: SHA_F, state: 'running', reason: null });
    } finally {
      await setCaps(caps);
      await q(`UPDATE deploy_runs SET status='cancelled' WHERE project_id=$1 AND status='waiting_ci'`, [
        d.w.projectId,
      ]);
    }
  });

  it('an environment without ci in its gate deploys as before and asks for no CI run', async () => {
    const o = await d.observe(parseFixture(P5_RECIPE_YAML), { salt: '1' });
    await ok(d.approve(o.hash));
    await q(`UPDATE deploy_runs SET status='cancelled' WHERE project_id=$1 AND status='waiting_ci'`, [
      d.w.projectId,
    ]);
    const before = await q(`SELECT count(*)::int AS n FROM ci_runs`);
    const res = await deploy(SHA_E);
    expect(res.runs[0]?.status).not.toBe('waiting_ci');
    expect(await ciCommands(SHA_E)).toHaveLength(0);
    expect(await q(`SELECT count(*)::int AS n FROM ci_runs`)).toEqual(before);
  });
});

describe('the CI gate lint, recomputed when shown', () => {
  const stale = [
    { level: 'warn' as const, code: 'ci_unsatisfiable' as const, env: 'local', message: 'stale' },
    { level: 'warn' as const, code: 'hand_edited' as const, env: 'local', message: 'kept' },
  ];
  it('drops ci_unsatisfiable once a repository has approved CI checks, and keeps the rest', async () => {
    const lint = await withCiGateLint(ctx().pool, d.w.projectId, parseFixture(RECIPE), stale);
    expect(lint.map((l) => l.code)).toEqual(['hand_edited']);
  });
  it('still warns when the gate needs CI and no repository is covered', async () => {
    const lint = await withCiGateLint(
      ctx().pool,
      '00000000-0000-4000-8000-000000000000',
      parseFixture(RECIPE),
      stale,
    );
    expect(lint.filter((l) => l.code === 'ci_unsatisfiable')).toEqual([
      expect.objectContaining({ env: 'local', message: expect.stringContaining('no repository') }),
    ]);
  });
});

describe('ciSnapshot and ciHoldText', () => {
  const repo = (name: string, state: 'passed' | 'failed' | 'running' | null, covered = true) => ({
    repoId: name,
    repoName: name,
    commit: 'f'.repeat(40),
    role: name === 'host' ? ('deploy' as const) : ('submodule' as const),
    covered,
    definitionSha: 'x',
    result: state ? { runId: `${name}-run`, state, finishedAt: null } : null,
  });
  it('lists the deployed repository first, then the submodules, each with its state', () => {
    const s = ciSnapshot({
      state: 'failing',
      failing: [repo('core', 'failed')],
      pending: [repo('lib', null)],
      passed: [repo('host', 'passed')],
      notChecked: [repo('docs', null, false)],
      missing: [],
    });
    expect(s.state).toBe('failing');
    expect(s.repos.map((r) => [r.repoName, r.state])).toEqual([
      ['host', 'passed'],
      ['core', 'failed'],
      ['lib', 'not_run'],
      ['docs', 'not_checked'],
    ]);
    expect(ciHoldText('failing', s.repos)).toBe(
      'Blocked: CI failing in core on fffffff. It deploys by itself once CI passes.',
    );
    expect(ciHoldText('pending', s.repos)).toBe('Waiting for CI checks: lib (not run yet).');
  });
});

describe('carryRefused', () => {
  const entry = (repoId: string, commit: string, state: CiHoldRepo['state'], reason: string | null = null) =>
    ({
      repoId,
      repoName: repoId,
      commit,
      role: 'deploy',
      state,
      ciRunId: null,
      reason,
    }) as CiHoldRepo;
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);

  it('keeps a stored refusal for the same repository and commit that still has no result', () => {
    const fresh = { state: 'pending' as const, repos: [entry('r1', A, 'not_run')] };
    // read back from jsonb: keys in another order
    const stored = {
      repos: [{ reason: 'no CI workstation', state: 'refused', commit: A, repoId: 'r1' }],
      state: 'failing',
    };
    expect(carryRefused(fresh, stored)).toEqual({
      state: 'failing',
      repos: [entry('r1', A, 'refused', 'no CI workstation')],
    });
  });

  it('does not carry it to another commit, over a result, or without a stored snapshot', () => {
    const stored = { state: 'failing', repos: [entry('r1', A, 'refused', 'x')] };
    const other = { state: 'pending' as const, repos: [entry('r1', B, 'not_run')] };
    expect(carryRefused(other, stored)).toBe(other);
    const running = { state: 'pending' as const, repos: [entry('r1', A, 'running')] };
    expect(carryRefused(running, stored)).toBe(running);
    expect(carryRefused(other, null)).toBe(other);
  });
});
