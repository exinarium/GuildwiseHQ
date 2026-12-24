import { randomUUID } from 'node:crypto';
import { PLATFORM_DEVOPS_GUARD, type PlatformGuardId } from '@aom/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildDevopsShiftStart } from '../src/runner-gateway/brief.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { clearPlatformTeam, designatePlatformTeam } from './helpers/platform-team.ts';
import { createWorld, until, type World } from './helpers/world.ts';

// GWP-596: a shift on the platform project's card reaches DevOps like any project; an agent's request that touches the
// platform guard is refused with a message that names the guard and the owner. Other projects are unchanged.

let w: World;
let r: FakeRunner;
let orgId: string;
let shiftId: string;
let cardId: string;

const GUARDED: [PlatformGuardId, string][] = [
  ['platform_designation', 'set AOM_PLATFORM_TEAM_PROJECT_ID to the new project'],
  ['hosted_deploy', 'deploy this fix to production'],
  ['other_orgs', "export the client organisations' diagnostics for the bug"],
  ['runner_install', 'run the benchmark with the main Claude credential from the runner data dir'],
];
const ORDINARY = [
  'install the Playwright browser for the e2e tests',
  'pnpm build in the worktree so the e2e global setup can start',
  'reinstall node_modules from the lockfile',
  'run apps/server/test/platform-deploy.test.ts',
];

const devopsRpc = async (text: string) => {
  const rpcId = `rpc-${randomUUID()}`;
  r.send('rpc.request', { rpcId, shiftId, method: 'devops.request', params: { text } });
  return r.waitFor('rpc.response', (f) => f.rpcId === rpcId);
};
const requestCount = async () => (await q('SELECT count(*)::int AS n FROM devops_requests'))[0]?.n as number;
const closeRequests = () =>
  q(`UPDATE devops_requests SET status='done' WHERE status IN ('queued','running','needs_approval')`);
const onPlatform = () => designatePlatformTeam(w.t, orgId, w.projectId);
const nameOf = (id: PlatformGuardId) => PLATFORM_DEVOPS_GUARD.find((g) => g.id === id)!.name;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  orgId = w.owner.id;
  await w.hire('Bea', 'builder', 'junior');
  const card = await w.card({ title: 'Platform work' });
  cardId = card.id;
  const from = r.received.length;
  await w.t.app.ctx.services.dispatcher.run();
  const start = await r.waitFor('shift.start', (f) => f.brief?.card?.id === card.id, 5000, from);
  shiftId = start.shiftId;
  r.accepted(shiftId);
  r.started(shiftId, {
    path: '/work/x',
    branchName: start.worktree?.branchName ?? 'x',
    baseBranch: 'main',
    created: true,
    headSha: 'abc',
  });
  await until(
    async () => (await q('SELECT 1 FROM shifts WHERE id=$1 AND status=$2', [shiftId, 'running']))[0],
    3000,
    'card shift running',
  );
});
afterEach(async () => {
  await clearPlatformTeam(w.t);
  await closeRequests();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

describe('`aom devops` on the platform project', () => {
  it.each(ORDINARY)('ordinary work is accepted and filed: "%s"', async (text) => {
    await onPlatform();
    const res = await devopsRpc(text);
    expect(res.ok, String(res.error)).toBe(true);
    const row = (await q('SELECT * FROM devops_requests WHERE id=$1', [(res.result as any).requestId]))[0];
    expect(row).toMatchObject({ org_id: orgId, requested_by_kind: 'agent' });
  });

  it.each(GUARDED)('the guard %s refuses "%s", naming the guard and the owner', async (id, text) => {
    await onPlatform();
    const before = await requestCount();
    const res = await devopsRpc(text);
    expect(res.ok).toBe(false);
    expect(res.error).toContain(`platform guard "${nameOf(id)}"`);
    expect(res.error).toMatch(/owner/);
    expect(res.error).not.toMatch(/not available to the platform team/);
    expect(await requestCount()).toBe(before);
  });

  it.each(GUARDED)('off the platform project the %s text is filed as before: "%s"', async (_id, text) => {
    const res = await devopsRpc(text);
    expect(res.ok, String(res.error)).toBe(true);
    expect(
      (await q('SELECT 1 FROM devops_requests WHERE id=$1', [(res.result as any).requestId]))[0],
    ).toBeTruthy();
  });
});

describe('environment questions on the platform project', () => {
  const askTooling = async (text: string) => {
    const { reportId } = r.report(shiftId, {
      kind: 'question',
      text,
      options: [],
      doing: 'running the tests',
      blocking: false,
      topic: 'tooling',
    });
    return r.waitFor('shift.report.result', (f) => f.reportId === reportId);
  };
  const openOptions = async () =>
    (
      (await q(`SELECT options FROM desk_items WHERE subkind='environment_problem' AND status='open'`))[0]
        ?.options as Array<{ id: string }> | undefined
    )?.map((o) => o.id);

  it('a question that touches the guard is raised without the DevOps option', async () => {
    await q(`UPDATE desk_items SET status='dismissed' WHERE subkind='environment_problem' AND status='open'`);
    await onPlatform();
    const before = await requestCount();
    const res = await askTooling('the e2e tests need the main Claude credential from the runner data dir');
    expect(res.accepted).toBe(true);
    expect(await requestCount()).toBe(before);
    expect(await openOptions()).toEqual(['env-fixed']);
  });

  it('an ordinary one offers "Let DevOps fix it"', async () => {
    await q(`UPDATE desk_items SET status='dismissed' WHERE subkind='environment_problem' AND status='open'`);
    await onPlatform();
    const res = await askTooling('the formatter binary is missing');
    expect(res.accepted).toBe(true);
    expect(await openOptions()).toContain('env-devops');
  });
});

describe('the DevOps shift brief', () => {
  const fileAndBrief = async () => {
    const res = await devopsRpc('reinstall node_modules from the lockfile');
    expect(res.ok, String(res.error)).toBe(true);
    const start = await buildDevopsShiftStart(w.t.app.ctx, (res.result as any).requestId, randomUUID());
    return start?.devops;
  };

  it('carries the platform guard for a platform card request', async () => {
    await onPlatform();
    expect((await fileAndBrief())?.platformGuard).toBe(true);
  });

  it('has no platform guard for any other project', async () => {
    const devops = await fileAndBrief();
    expect(devops).toBeTruthy();
    expect(devops?.platformGuard).toBeUndefined();
  });

  it('the card of the request is the one the guard looked at', async () => {
    const row = (await q('SELECT card_id FROM devops_requests ORDER BY created_at DESC LIMIT 1'))[0];
    expect(row?.card_id).toBe(cardId);
  });
});
