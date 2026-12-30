import { randomUUID } from 'node:crypto';
import { DESK_SUBKIND, WORKING_BRANCH_SUBKIND } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyEnvEnsureResult, hasOpenEmptyRepoItem } from '../src/commands/workstation-setup.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { addMember, connectMemberRunner } from './helpers/members.ts';
import { pipeline } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import {
  createWorld,
  MOCK_RUNTIME,
  ok,
  pairWorkstation,
  REPO_SSH,
  REPO_URL,
  type Session,
  type World,
} from './helpers/world.ts';

/**
 * uat-runner-fixes-3 finding 5: an empty bare repository (no commits, HEAD -> master, working branch main) gave four shifts
 * worktree_failed "working branch 'main' does not exist" and a question about which branch is the working branch, before
 * the CEO escalated to DevOps. Now: the cards wait on the environment and the owner gets ONE desk item with a one-click
 * "Create the first commit on main", which the runner does.
 */

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ hello: false });
  r.hello({
    repos: [{ remoteUrl: REPO_SSH, localPath: '/tmp/toy', headBranch: 'main' }],
    runtimes: MOCK_RUNTIME,
    sudoKey: { keyId: 'abcd1234abcd1234', publicKey: 'AAAA' },
  });
  await r.waitFor('welcome');
  await w.t.app.ctx.notifier.flush();
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const nextCommand = (type: string, from = 0) =>
  r
    .waitFor('command', (c) => c.command === type, 5000, from)
    .then(async (c) => {
      await r.barrier();
      return c;
    });
const answer = (commandId: string, result: unknown) =>
  r.send('command.result', { commandId, ok: true, result });
const settle = async () => {
  await r.barrier(); // the frames sent so far are handled and their events committed
  await w.t.app.ctx.notifier.flush(); // reactions to those events have run
  await r.barrier(); // what was sent meanwhile has had a turn to arrive before a count
};
/** env.ensure commands this runner has received so far. */
const ensuresOn = (runner: FakeRunner) =>
  runner.of('command').filter((c) => c.command === 'env.ensure').length;
/**
 * The server sends a queued command after it has answered the frame that queued it (the delivery is not awaited), so a
 * barrier is no sync point for it: wait until the expected count is there (bounded, below the test timeout so this
 * message is what a failure shows), then check it is exactly that.
 */
const ENSURE_WAIT_MS = 10_000;
async function expectEnsures(runner: FakeRunner, expected: number) {
  const deadline = Date.now() + ENSURE_WAIT_MS;
  while (ensuresOn(runner) < expected && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 10));
  }
  expect(
    ensuresOn(runner),
    `env.ensure commands on the runner (expected ${expected}, waited up to ${ENSURE_WAIT_MS} ms)`,
  ).toBe(expected);
}
/** env.ensure commands queued for a workstation: the row is committed before the frame that queued it is answered. */
const queuedEnsures = async (workstationId: string) =>
  Number(
    (
      await q(
        `SELECT count(*)::int AS n FROM runner_commands WHERE workstation_id=$1 AND type='env.ensure'`,
        [workstationId],
      )
    )[0]!.n,
  );
const items = (subkind: string, status = 'open') =>
  q(`SELECT * FROM desk_items WHERE subkind=$1 AND status=$2 ORDER BY created_at`, [subkind, status]);
const emptyReport = (branch = 'main') => ({
  state: 'failed',
  stacks: [],
  tools: [
    {
      stack: 'repository',
      tool: 'toy',
      status: 'failed',
      detail: 'the repository is empty: it has no commits yet',
    },
  ],
  summary: 'Not ready: toy (the repository is empty: it has no commits yet)',
  logTail: [],
  emptyRepos: [{ repoId: w.repoId, name: 'toy', branch }],
});

async function reset() {
  await freshState();
  await q('DELETE FROM project_environments');
  await q(`DELETE FROM desk_items WHERE subkind = ANY($1)`, [
    [DESK_SUBKIND.repoEmpty, WORKING_BRANCH_SUBKIND, DESK_SUBKIND.environmentAttention],
  ]);
  await q(`UPDATE project_repos SET working_branch='main' WHERE id=$1`, [w.repoId]);
}

describe('an empty repository', () => {
  it('a shift turned away on an empty repository: no branch question, the environment is checked, one desk item', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    const card = await w.card({ title: 'First feature' });
    const from = r.received.length;
    w.t.app.ctx.services.dispatcher.cooldown.clear();
    await p.reject('Bea', 'worktree_failed', {
      detail:
        "working branch 'main' does not exist in this repo; creating it failed: the default branch 'master' has no commits",
      branchProblem: { base: 'main', defaultBranch: 'master', branches: [], emptyRepository: true },
    });
    expect(await items(WORKING_BRANCH_SUBKIND)).toEqual([]);
    const [item, ...rest] = await items(DESK_SUBKIND.repoEmpty);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ kind: 'alert', title: 'toy has no commits yet' });
    expect(item?.body).toContain('Create the first commit on main');
    expect(item?.data).toMatchObject({ repoId: w.repoId, workstationId: w.workstationId, branch: 'main' });
    // the environment is checked again (with the working branch), so the cards wait on it instead of failing shifts
    const env = await nextCommand('env.ensure', from);
    expect((env.payload as any).repos.find((x: any) => x.name === 'toy').workingBranch).toBe('main');
    const row = (await q('SELECT state FROM project_environments WHERE project_id=$1', [w.projectId]))[0];
    expect(row?.state).toBe('preparing');
    // the runner's report: still one item, and no second "environment" notice for the same thing
    answer(env.commandId, emptyReport());
    await settle();
    expect(await items(DESK_SUBKIND.repoEmpty)).toHaveLength(1);
    expect(await items(DESK_SUBKIND.environmentAttention)).toEqual([]);
    expect(
      (await q('SELECT state FROM project_environments WHERE project_id=$1', [w.projectId]))[0]?.state,
    ).toBe('failed');
    // the card is held back, not dispatched again
    await q('UPDATE cards SET retry_after=NULL WHERE id=$1', [card.id]);
    w.t.app.ctx.services.dispatcher.cooldown.clear();
    const starts = r.of('shift.start').length;
    await w.t.app.ctx.services.dispatcher.run();
    await r.barrier();
    expect(r.of('shift.start').length).toBe(starts);
  });

  it('the one click: repo.initial_commit with the branch and Commit as; done closes the item and checks again', async () => {
    await reset();
    await owner('PUT', `/api/projects/${w.projectId}/commit-as`, {
      commitAs: { name: 'Pieter', email: 'pieter@example.test' },
    });
    const from = r.received.length;
    await ok(owner('POST', `/api/projects/${w.projectId}/environment/check`));
    const env = await nextCommand('env.ensure', from);
    answer(env.commandId, emptyReport());
    await settle();
    expect(await items(DESK_SUBKIND.repoEmpty)).toHaveLength(1);

    const before = r.received.length;
    await ok(
      owner('POST', `/api/projects/${w.projectId}/repos/${w.repoId}/initial-commit`, {
        workstationId: w.workstationId,
      }),
    );
    const cmd = await nextCommand('repo.initial_commit', before);
    expect(cmd.payload).toMatchObject({
      projectId: w.projectId,
      repoId: w.repoId,
      branch: 'main',
      commitAs: { name: 'Pieter', email: 'pieter@example.test' },
    });
    // a refusal says why on a fresh item
    answer(cmd.commandId, { ok: false, error: 'could not push the first commit to origin (denied)' });
    await settle();
    const [again] = await items(DESK_SUBKIND.repoEmpty);
    expect(again?.body).toContain('The first commit was not made: could not push');
    // the second click works: the item closes and the environment is checked again
    const before2 = r.received.length;
    await ok(
      owner('POST', `/api/projects/${w.projectId}/repos/${w.repoId}/initial-commit`, {
        workstationId: w.workstationId,
      }),
    );
    const cmd2 = await nextCommand('repo.initial_commit', before2);
    answer(cmd2.commandId, { ok: true, sha: 'a'.repeat(40), branch: 'main' });
    await settle();
    expect(await items(DESK_SUBKIND.repoEmpty)).toEqual([]);
    const recheck = await nextCommand('env.ensure', before2);
    answer(recheck.commandId, { state: 'ready', stacks: [], tools: [], summary: 'Ready', logTail: [] });
    await settle();
    expect(
      (await q('SELECT state FROM project_environments WHERE project_id=$1', [w.projectId]))[0]?.state,
    ).toBe('ready');
  });

  it('only the project owner, and only for a repository reported empty', async () => {
    await reset();
    const stranger = await w.t.userSession('stranger-empty@example.test');
    const res = await w.t.req('POST', `/api/projects/${w.projectId}/repos/${w.repoId}/initial-commit`, {
      cookie: stranger.cookie,
      body: { workstationId: w.workstationId },
    });
    // REVIEW N2: exact statuses (a 500 must not pass), and a member of the project who is not its owner is refused too
    expect(res.status).toBe(404);
    const member = await addMember(w, 'member-empty');
    const byMember = await w.t.req('POST', `/api/projects/${w.projectId}/repos/${w.repoId}/initial-commit`, {
      cookie: member.cookie,
      body: { workstationId: w.workstationId },
    });
    expect(byMember.status).toBe(403);
    const notEmpty = await owner('POST', `/api/projects/${w.projectId}/repos/${w.repoId}/initial-commit`, {
      workstationId: w.workstationId,
    });
    expect(notEmpty.status).toBe(409);
  });
});

describe('an empty-repository report counts only for the repositories that were asked about', () => {
  const OTHER = '00000000-0000-4000-8000-00000000e0e0';
  const ensurePayload = () => ({
    requestId: randomUUID(),
    projectId: w.projectId,
    repos: [{ repoId: w.repoId, name: 'toy', workingBranch: 'main' }],
  });
  const recorded = async (requestId: string) =>
    (
      await q(`SELECT payload FROM events WHERE type='EnvironmentPrepared' AND payload->>'requestId'=$1`, [
        requestId,
      ])
    )[0]?.payload;

  it('a report naming only a repository that was not asked about opens nothing and records no such entry', async () => {
    await reset();
    const payload = ensurePayload();
    await applyEnvEnsureResult(
      w.t.app.ctx,
      w.workstationId,
      payload,
      true,
      { ...emptyReport(), emptyRepos: [{ repoId: OTHER, name: 'elsewhere', branch: 'main' }] },
      undefined,
    );
    expect(await items(DESK_SUBKIND.repoEmpty)).toEqual([]);
    expect((await recorded(payload.requestId))?.report.emptyRepos).toEqual([]);
  });

  it('an open item of an asked repository is not closed by a report about another one; a mixed report keeps the asked one', async () => {
    await reset();
    await applyEnvEnsureResult(w.t.app.ctx, w.workstationId, ensurePayload(), true, emptyReport(), undefined);
    const [open] = await items(DESK_SUBKIND.repoEmpty);
    expect(open).toMatchObject({ title: 'toy has no commits yet' });
    const payload = ensurePayload();
    await applyEnvEnsureResult(
      w.t.app.ctx,
      w.workstationId,
      payload,
      true,
      {
        ...emptyReport(),
        emptyRepos: [
          { repoId: w.repoId, name: 'renamed by the runner', branch: 'main' },
          { repoId: OTHER, name: 'elsewhere', branch: 'main' },
        ],
      },
      undefined,
    );
    const after = await items(DESK_SUBKIND.repoEmpty);
    expect(after.map((i) => i.id)).toEqual([open?.id]);
    expect((await recorded(payload.requestId))?.report.emptyRepos).toEqual([
      { repoId: w.repoId, name: 'toy', branch: 'main' },
    ]);
  });
});

describe('"Commit as" asked up front (finding 6)', () => {
  it('a new project created with Commit as has it set', async () => {
    const created = await ok<any>(
      owner('POST', '/api/projects', {
        key: 'CMA',
        name: 'Commit up front',
        commitAs: { name: 'Pieter', email: 'pieter@example.test' },
      }),
      201,
    );
    const id = created.project.id;
    expect(await ok<any>(owner('GET', `/api/projects/${id}/commit-as`))).toMatchObject({
      commitAs: { name: 'Pieter', email: 'pieter@example.test' },
    });
    expect(
      (
        await owner('POST', '/api/projects', {
          key: 'CMB',
          name: 'Bad',
          commitAs: { name: 'x', email: 'nope' },
        })
      ).status,
    ).toBe(400);
  });
});

describe('the first branch of an empty repository arrives by a sync (GWP-458)', () => {
  const syncStatus = (repoId: string, over: Record<string, unknown> = {}) => ({
    repoId,
    workingBranch: 'main',
    state: 'updated',
    ahead: 0,
    behind: 0,
    dirty: false,
    onBranch: true,
    checkedOutBranch: 'main',
    checkedAt: new Date().toISOString(),
    ...over,
  });
  const sendSync = async (repoId: string, over: Record<string, unknown> = {}) => {
    r.send('repo.sync_status', { status: syncStatus(repoId, over) });
    await settle();
  };
  const ensures = () => ensuresOn(r);
  /** The next env.ensure of `projectId`: the server may prepare another project on the same workstation at the same time. */
  const nextEnsureOf = (projectId: string, from = 0) =>
    r
      .waitFor(
        'command',
        (c) => c.command === 'env.ensure' && (c.payload as any).projectId === projectId,
        5000,
        from,
      )
      .then(async (c) => {
        await r.barrier();
        return c;
      });
  /** The check fails on the empty repository: one open "no commits yet" item. */
  async function emptyCheck(projectId: string, repoId: string) {
    const from = r.received.length;
    await ok(owner('POST', `/api/projects/${projectId}/environment/check`));
    const env = await nextEnsureOf(projectId, from);
    answer(env.commandId, { ...emptyReport(), emptyRepos: [{ repoId, name: 'toy', branch: 'main' }] });
    await settle();
  }

  it('first branch: the item is resolved and the check runs once; a repeated report changes nothing', async () => {
    await reset();
    await emptyCheck(w.projectId, w.repoId);
    expect(await items(DESK_SUBKIND.repoEmpty)).toHaveLength(1);
    const before = ensures();
    const queued = await queuedEnsures(w.workstationId);
    await sendSync(w.repoId);
    expect(await items(DESK_SUBKIND.repoEmpty)).toEqual([]);
    expect(await items(DESK_SUBKIND.repoEmpty, 'answered')).toHaveLength(1);
    await expectEnsures(r, before + 1);
    expect(await queuedEnsures(w.workstationId)).toBe(queued + 1);
    await sendSync(w.repoId);
    expect(ensures()).toBe(before + 1);
    expect(await queuedEnsures(w.workstationId)).toBe(queued + 1);
  });

  it('a repository that was not empty: an updated report asks for no check', async () => {
    await reset();
    const before = ensures();
    const queued = await queuedEnsures(w.workstationId);
    await sendSync(w.repoId);
    await sendSync(w.repoId, { state: 'behind', behind: 2 });
    expect(ensures()).toBe(before);
    expect(await queuedEnsures(w.workstationId)).toBe(queued);
  });

  it('a failed sync proves no branch: the item stays open and nothing is checked', async () => {
    await reset();
    await emptyCheck(w.projectId, w.repoId);
    const before = ensures();
    const queued = await queuedEnsures(w.workstationId);
    await sendSync(w.repoId, { state: 'error', detail: 'origin has no branch main' });
    await sendSync(w.repoId, { state: 'no_remote' });
    expect(await items(DESK_SUBKIND.repoEmpty)).toHaveLength(1);
    expect(ensures()).toBe(before);
    expect(await queuedEnsures(w.workstationId)).toBe(queued);
  });

  it('two projects on the same remote are each checked once', async () => {
    await reset();
    const created = await ok<any>(owner('POST', '/api/projects', { key: 'EMP', name: 'Second' }), 201);
    const second = created.project.id as string;
    const fromAdd = r.received.length;
    const added = await ok<any>(
      owner('POST', `/api/projects/${second}/repos`, { name: 'toy', remoteUrl: REPO_URL }),
      201,
    );
    const repo2 = added.repos[0].id as string;
    // Adding the repository makes the server prepare the new project on this workstation (repo_found). Wait for that
    // command before the checks: it is not the check of either project below and must not be taken for one of them.
    await settle();
    await nextEnsureOf(second, fromAdd);
    await emptyCheck(w.projectId, w.repoId);
    await emptyCheck(second, repo2);
    expect(await items(DESK_SUBKIND.repoEmpty)).toHaveLength(2);
    expect((await items(DESK_SUBKIND.repoEmpty)).map((i) => i.project_id).sort()).toEqual(
      [w.projectId, second].sort(),
    );
    const before = ensures();
    const queued = await queuedEnsures(w.workstationId);
    const fromSync = r.received.length;
    await sendSync(w.repoId);
    // one re-check per project: wait until both have arrived, then check that each project got exactly one
    await nextEnsureOf(w.projectId, fromSync);
    await nextEnsureOf(second, fromSync);
    await r.barrier();
    const checkedSince = (projectId: string) =>
      (r.received.slice(fromSync) as any[]).filter(
        (c) => c.type === 'command' && c.command === 'env.ensure' && c.payload?.projectId === projectId,
      ).length;
    expect(checkedSince(w.projectId)).toBe(1);
    expect(checkedSince(second)).toBe(1);
    expect(await items(DESK_SUBKIND.repoEmpty)).toEqual([]);
    await expectEnsures(r, before + 2);
    expect(await queuedEnsures(w.workstationId)).toBe(queued + 2);
    await sendSync(repo2);
    expect(ensures()).toBe(before + 2);
    expect(await queuedEnsures(w.workstationId)).toBe(queued + 2);
  });

  it('a project the bootstrap job holds: the item is resolved, no check', async () => {
    await reset();
    await emptyCheck(w.projectId, w.repoId);
    const job = '00000000-0000-4000-8000-0000000000b1';
    await q(
      `INSERT INTO bootstrap_jobs (id, org_id, project_id, started_by, workstation_id, spec, created_at, updated_at)
       SELECT $1, p.org_id, p.id, x.user_id, x.id, '{}', now(), now()
         FROM projects p, workstations x WHERE p.id=$2 AND x.id=$3`,
      [job, w.projectId, w.workstationId],
    );
    await q(
      `INSERT INTO bootstrap_steps (job_id, step, position, state, updated_at) VALUES ($1,'commit',7,'waiting',now())`,
      [job],
    );
    const before = ensures();
    const queued = await queuedEnsures(w.workstationId);
    try {
      await sendSync(w.repoId);
      expect(await items(DESK_SUBKIND.repoEmpty)).toEqual([]);
      expect(ensures()).toBe(before);
      expect(await queuedEnsures(w.workstationId)).toBe(queued);
    } finally {
      await q('DELETE FROM bootstrap_jobs WHERE id=$1', [job]);
    }
  });
});

describe('the first-branch check stays in the reporting workstation’s projects (GWP-476)', () => {
  const syncStatus = (repoId: string) => ({
    repoId,
    workingBranch: 'main',
    state: 'updated',
    ahead: 0,
    behind: 0,
    dirty: false,
    onBranch: true,
    checkedOutBranch: 'main',
    checkedAt: new Date().toISOString(),
  });
  const settleOn = async (runner: FakeRunner) => {
    await runner.barrier(); // the frames this runner sent are handled and their events committed
    await w.t.app.ctx.notifier.flush(); // reactions to those events have run
    await runner.barrier(); // what was sent to this runner meanwhile has had a turn to arrive before a count
  };
  const sendSyncFrom = async (runner: FakeRunner, repoId: string) => {
    runner.send('repo.sync_status', { status: syncStatus(repoId) });
    await settleOn(runner);
  };
  /** The environment check of `projectId`, run by `session` and answered by `runner`: one open "no commits yet" item. */
  async function emptyCheckOn(session: Session, runner: FakeRunner, projectId: string, repoId: string) {
    const from = runner.received.length;
    await ok(w.t.req('POST', `/api/projects/${projectId}/environment/check`, { cookie: session.cookie }));
    const env = await runner.waitFor('command', (c) => c.command === 'env.ensure', 5000, from);
    await runner.barrier();
    runner.send('command.result', {
      commandId: env.commandId,
      ok: true,
      result: { ...emptyReport(), emptyRepos: [{ repoId, name: 'toy', branch: 'main' }] },
    });
    await settleOn(runner);
  }
  const itemOf = async (projectId: string) =>
    (
      await q(`SELECT * FROM desk_items WHERE subkind=$1 AND project_id=$2`, [
        DESK_SUBKIND.repoEmpty,
        projectId,
      ])
    )[0];
  const lastSeq = async (projectId: string) =>
    String((await q('SELECT COALESCE(max(seq),0) AS s FROM events WHERE project_id=$1', [projectId]))[0]!.s);
  const commandsOn = async (workstationId: string) =>
    Number(
      (await q('SELECT count(*)::int AS n FROM runner_commands WHERE workstation_id=$1', [workstationId]))[0]!
        .n,
    );

  // organization B: another user, their own organization and project, on the same repository address
  let otherOwner: Session;
  let projB: string;
  let repoB: string;
  let wsB: { workstationId: string; runnerToken: string };
  let rB: FakeRunner;
  beforeAll(async () => {
    otherOwner = await w.t.userSession(uniqueEmail('other-org'));
    const created = await ok<any>(
      w.t.req('POST', '/api/projects', { cookie: otherOwner.cookie, body: { key: 'OTB', name: 'Other' } }),
      201,
    );
    projB = created.project.id;
    const added = await ok<any>(
      w.t.req('POST', `/api/projects/${projB}/repos`, {
        cookie: otherOwner.cookie,
        body: { name: 'toy', remoteUrl: REPO_URL },
      }),
      201,
    );
    repoB = added.repos[0].id;
    wsB = await pairWorkstation(w.t, otherOwner, 'other-box');
    rB = await FakeRunner.connect(w.baseUrl, wsB.runnerToken);
    // a key, so environment work can be queued on B's workstation at all (else "nothing queued on B" proves nothing)
    rB.hello({
      repos: [{ remoteUrl: REPO_SSH, localPath: '/tmp/toy-other', headBranch: 'main' }],
      runtimes: MOCK_RUNTIME,
      sudoKey: { keyId: 'beefbeefbeefbeef', publicKey: 'BBBB' },
    });
    await rB.waitFor('welcome');
    await w.t.app.ctx.notifier.flush();
  });
  afterAll(() => rB?.close());

  it('the two projects are in two organizations', async () => {
    const orgs = await q('SELECT id, org_id FROM projects WHERE id = ANY($1)', [[w.projectId, projB]]);
    expect(orgs).toHaveLength(2);
    expect(orgs[0]!.org_id).not.toBe(orgs[1]!.org_id);
  });

  it('a sync from A resolves only A’s item; nothing is written to B or queued on its workstation', async () => {
    await reset();
    await emptyCheckOn(w.owner, r, w.projectId, w.repoId);
    // B's own check queues env.ensure on B's runner: the negative assertions below are not vacuous
    const bEnsures = ensuresOn(rB);
    await emptyCheckOn(otherOwner, rB, projB, repoB);
    await expectEnsures(rB, bEnsures + 1);
    const itemA = await itemOf(w.projectId);
    const itemB = await itemOf(projB);
    expect(itemA?.status).toBe('open');
    expect(itemB?.status).toBe('open');

    const seqB = await lastSeq(projB);
    const cmdsB = await commandsOn(wsB.workstationId);
    const framesB = rB.of('command').length;
    const aEnsures = ensuresOn(r);
    await sendSyncFrom(r, w.repoId);
    await settleOn(rB);

    expect((await itemOf(w.projectId))?.status).toBe('answered');
    await expectEnsures(r, aEnsures + 1);
    expect(await itemOf(projB)).toEqual(itemB);
    expect(await lastSeq(projB)).toBe(seqB);
    expect(await commandsOn(wsB.workstationId)).toBe(cmdsB);
    expect(rB.of('command').length).toBe(framesB);

    // positive control: B's own sync resolves B's item
    await sendSyncFrom(rB, repoB);
    expect((await itemOf(projB))?.status).toBe('answered');
    await expectEnsures(rB, bEnsures + 2);
  });

  it('hasOpenEmptyRepoItem: false for a workstation whose user has no project with an open item', async () => {
    await reset();
    await emptyCheckOn(otherOwner, rB, projB, repoB);
    expect((await itemOf(projB))?.status).toBe('open');
    const pool = w.t.app.ctx.pool;
    expect(await hasOpenEmptyRepoItem(pool, w.repoId, w.workstationId)).toBe(false);
    expect(await hasOpenEmptyRepoItem(pool, repoB, w.workstationId)).toBe(false);
    expect(await hasOpenEmptyRepoItem(pool, w.repoId, wsB.workstationId)).toBe(true);
    // and the first-branch path is not entered by A's sync
    const itemB = await itemOf(projB);
    const seqB = await lastSeq(projB);
    const cmdsB = await commandsOn(wsB.workstationId);
    const framesB = rB.of('command').length;
    await sendSyncFrom(r, w.repoId);
    await settleOn(rB);
    expect(await itemOf(projB)).toEqual(itemB);
    expect(await lastSeq(projB)).toBe(seqB);
    expect(await commandsOn(wsB.workstationId)).toBe(cmdsB);
    expect(rB.of('command').length).toBe(framesB);
  });

  it('a member removed or only invited no longer resolves or re-checks the project', async () => {
    const member = await addMember(w, 'gone');
    const rm = await connectMemberRunner(w, member);
    try {
      for (const status of ['removed', 'invited']) {
        await reset();
        await emptyCheckOn(w.owner, r, w.projectId, w.repoId);
        await q('UPDATE project_members SET status=$3 WHERE project_id=$1 AND user_id=$2', [
          w.projectId,
          member.id,
          status,
        ]);
        expect(await hasOpenEmptyRepoItem(w.t.app.ctx.pool, w.repoId, member.workstationId)).toBe(false);
        const item = await itemOf(w.projectId);
        const before = ensuresOn(r);
        const queued = await queuedEnsures(w.workstationId);
        await sendSyncFrom(rm, w.repoId);
        await settleOn(r);
        expect(await itemOf(w.projectId)).toEqual(item);
        expect(ensuresOn(r)).toBe(before);
        expect(await queuedEnsures(w.workstationId)).toBe(queued);
      }
      // an active member's sync does resolve it (the same check within one organization)
      await q(`UPDATE project_members SET status='active' WHERE project_id=$1 AND user_id=$2`, [
        w.projectId,
        member.id,
      ]);
      expect(await hasOpenEmptyRepoItem(w.t.app.ctx.pool, w.repoId, member.workstationId)).toBe(true);
      const before = ensuresOn(r);
      await sendSyncFrom(rm, w.repoId);
      await settleOn(r);
      expect((await itemOf(w.projectId))?.status).toBe('answered');
      await expectEnsures(r, before + 1);
    } finally {
      await q(`UPDATE project_members SET status='removed' WHERE project_id=$1 AND user_id=$2`, [
        w.projectId,
        member.id,
      ]);
      rm.close();
    }
  });
});
