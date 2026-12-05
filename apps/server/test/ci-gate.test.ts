import { randomUUID } from 'node:crypto';
import { type CiGateFacts, type Gate, GateSchema } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ciRequestsFor, collectCiFacts, ensureCiCommitSet } from '../src/delivery/ci-gate.ts';
import { evaluateEnvGate } from '../src/delivery/gate.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld } from './helpers/delivery.ts';

/** The CI gate's repositories and commits: the deployed repository plus the submodules its commit pins. */
let d: DeliveryWorld;
let hostId: string;
let coreId: string;
const HOST = 'a'.repeat(40);
const CORE = 'b'.repeat(40);

beforeAll(async () => {
  d = await deliveryWorld();
  coreId = d.w.repoId;
  hostId = randomUUID();
  await q(
    `INSERT INTO project_repos (id, project_id, name, remote_url, remote_url_normalized, working_branch, forge_kind)
     VALUES ($1,$2,'acme/hosting','git@github.com:acme/hosting.git','github.com/acme/hosting','main','github')`,
    [hostId, d.w.projectId],
  );
});
afterAll(async () => {
  await d.w.t.close();
  await closeAdminPool();
});

const ctx = () => d.w.t.app.ctx;
const hostRepo = () => ({
  id: hostId,
  name: 'acme/hosting',
  remote_url_normalized: 'github.com/acme/hosting',
  working_branch: 'main',
});

describe('ensureCiCommitSet and collectCiFacts', () => {
  it('without the pins read, the set is not known (fails closed)', async () => {
    const f = await collectCiFacts(ctx().pool, { projectId: d.w.projectId, repo: hostRepo(), commit: HOST });
    expect(f.known).toBe(false);
    expect(f.reason).toContain('not read yet');
  });

  it('reads the pins once, maps them to the project repositories and caches them', async () => {
    const coreUrl = (await q('SELECT remote_url_normalized FROM project_repos WHERE id=$1', [coreId]))[0]!
      .remote_url_normalized as string;
    const probe = vi.spyOn(ctx().services.commitProbe, 'probe').mockResolvedValue({
      kind: 'commit',
      sha: HOST,
      shortSha: HOST.slice(0, 7),
      subject: null,
      author: null,
      committedAt: null,
      submodules: [
        { path: 'core', remoteUrlNormalized: coreUrl, commit: CORE },
        { path: 'vendor/x', remoteUrlNormalized: 'github.com/someone/else', commit: 'c'.repeat(40) },
      ],
    });
    try {
      const p = {
        projectId: d.w.projectId,
        repo: hostRepo(),
        commit: HOST,
        workstationId: d.w.workstationId,
      };
      expect(await ensureCiCommitSet(ctx(), p)).toEqual({ ok: true });
      expect(await ensureCiCommitSet(ctx(), p)).toEqual({ ok: true });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(probe.mock.calls[0]?.[1]).toMatchObject({ sha: HOST, submodules: true });
    } finally {
      probe.mockRestore();
    }
    const f = await collectCiFacts(ctx().pool, { projectId: d.w.projectId, repo: hostRepo(), commit: HOST });
    expect(f.known).toBe(true);
    // the repository outside the project is left out; neither has CI checks, so both are "not checked"
    expect(f.repos.map((r) => [r.repoId, r.commit, r.role, r.covered])).toEqual([
      [hostId, HOST, 'deploy', false],
      [coreId, CORE, 'submodule', false],
    ]);
  });

  it('an outdated or offline runner gives a plain reason, and a short commit is refused', async () => {
    const probe = vi.spyOn(ctx().services.commitProbe, 'probe').mockResolvedValue({ kind: 'outdated' });
    try {
      const r = await ensureCiCommitSet(ctx(), {
        projectId: d.w.projectId,
        repo: hostRepo(),
        commit: 'e'.repeat(40),
        workstationId: d.w.workstationId,
      });
      expect(r).toEqual({ ok: false, reason: expect.stringContaining('must be updated') });
    } finally {
      probe.mockRestore();
    }
    expect(
      await ensureCiCommitSet(ctx(), {
        projectId: d.w.projectId,
        repo: hostRepo(),
        commit: 'abc1234',
        workstationId: d.w.workstationId,
      }),
    ).toEqual({ ok: false, reason: 'the full commit is not known' });
  });

  it('the env gate collects CI facts only when a gate requires ci', async () => {
    const ci = GateSchema.parse({ requires: [{ checksPassed: 'ci' }] }) as Gate;
    const base = {
      orgId: d.orgId,
      projectId: d.w.projectId,
      production: false,
      commit: HOST,
      now: ctx().clock.now(),
      repo: hostRepo(),
    };
    const v = await evaluateEnvGate(ctx().pool, { ...base, env: { gate: ci } });
    expect(v.satisfied).toBe(false);
    expect(v.ci?.state).toBe('unavailable');
    expect(v.ci?.notChecked.map((r) => r.repoName)).toEqual(['acme/hosting', expect.any(String)]);
    expect(v.missingOther).toEqual([]);
    const none = await evaluateEnvGate(ctx().pool, { ...base, env: { gate: 'none' } });
    expect(none.ci).toBeUndefined();
    expect(none.satisfied).toBe(true);
  });
});

describe('ciRequestsFor', () => {
  const facts: CiGateFacts = {
    known: true,
    repos: [
      {
        repoId: 'a',
        repoName: 'a',
        commit: HOST,
        role: 'deploy',
        covered: true,
        definitionSha: 'x',
        result: null,
      },
      {
        repoId: 'b',
        repoName: 'b',
        commit: CORE,
        role: 'submodule',
        covered: true,
        definitionSha: 'x',
        result: { runId: 'r', state: 'error', finishedAt: null },
      },
      {
        repoId: 'c',
        repoName: 'c',
        commit: CORE,
        role: 'submodule',
        covered: true,
        definitionSha: 'x',
        result: { runId: 'r', state: 'failed', finishedAt: null },
      },
      {
        repoId: 'd',
        repoName: 'd',
        commit: CORE,
        role: 'submodule',
        covered: false,
        definitionSha: null,
        result: null,
      },
      {
        repoId: 'e',
        repoName: 'e',
        commit: CORE,
        role: 'submodule',
        covered: true,
        awaitingApproval: true,
        definitionSha: null,
        result: null,
      },
    ],
  };
  it('asks for missing results; an error only on a new request; never a failure, an uncovered or unapproved one', () => {
    expect(ciRequestsFor(facts, { retryErrors: false })).toEqual([{ repoId: 'a', commit: HOST }]);
    expect(ciRequestsFor(facts, { retryErrors: true })).toEqual([
      { repoId: 'a', commit: HOST },
      { repoId: 'b', commit: CORE },
    ]);
  });
});
