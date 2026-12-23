import { RELEASE_FACTS_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { enqueueRunnerCommand } from '../src/runner-gateway/commands-queue.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { addMember, connectMemberRunner } from './helpers/members.ts';
import { createWorld, MOCK_RUNTIME, ok, pairWorkstation, type Session, type World } from './helpers/world.ts';

/**
 * GWP-536: a runner reports the sync status only for a clone it holds, of a project its user is an active member of.
 * Anything else writes nothing, asks nothing (no release facts, no command) and is logged, on both entry points
 * (`repo.sync_status` and the `command.result` of `repo.sync`).
 */

const REMOTE_B = 'https://github.com/other-org/secret.git';
const REMOTE_B_SSH = 'git@github.com:other-org/secret.git';

let w: World;
let rA: FakeRunner;
let rB: FakeRunner;
let repoB: string;
let wsB: string;
let warn: ReturnType<typeof vi.spyOn>;
const extra: FakeRunner[] = [];

const status = (repoId: string) => ({
  repoId,
  workingBranch: 'dev',
  state: 'updated',
  ahead: 0,
  behind: 0,
  dirty: false,
  onBranch: true,
  checkedOutBranch: 'dev',
  checkedAt: new Date().toISOString(),
});
const settle = async (r: FakeRunner) => {
  await r.barrier();
  await w.t.app.ctx.notifier.flush();
};
const sendStatus = async (r: FakeRunner, repoId: string) => {
  r.send('repo.sync_status', { status: status(repoId) });
  await settle(r);
};
const syncRows = (workstationId: string, repoId: string) =>
  q('SELECT * FROM repo_sync_status WHERE workstation_id=$1 AND project_repo_id=$2', [workstationId, repoId]);
const factsRows = (repoId: string) =>
  q('SELECT * FROM repo_release_facts WHERE project_repo_id=$1', [repoId]);
const commandCount = async () =>
  Number(
    (
      await q(
        `SELECT count(*)::int AS n FROM runner_commands WHERE type IN ('repo.release_facts','repo.sync')`,
      )
    )[0]!.n,
  );
const eventCount = async () => Number((await q('SELECT count(*)::int AS n FROM events'))[0]!.n);
const refusals = () =>
  warn.mock.calls
    .map((c: unknown[]) => c[0] as any)
    .filter((o: any) => o && typeof o === 'object' && o.check);
const facts = (r: FakeRunner, from = 0) =>
  r.received.slice(from).filter((m) => m.type === 'command' && m.command === 'repo.release_facts');

/** A `repo.sync` command queued for `workstationId` and sent: the runner answers it with `answerRepoId`. */
async function answerSync(r: FakeRunner, workstationId: string, commandRepoId: string, answerRepoId: string) {
  const from = r.received.length;
  await enqueueRunnerCommand(w.t.app.ctx.pool, workstationId, 'repo.sync', {
    repoId: commandRepoId,
    remoteUrlNormalized: 'github.com/acme/toy',
    workingBranch: 'dev',
  });
  await w.t.app.ctx.services.gateway.deliverPending(workstationId);
  const cmd = await r.waitFor('command', (c) => c.command === 'repo.sync', 5000, from);
  await r.barrier();
  r.send('command.result', { commandId: cmd.commandId, ok: true, result: status(answerRepoId) });
  await settle(r);
}

/** Nothing changed in the world since `before`, and nothing was sent to the runners. */
async function expectUntouched(before: Snap, r: FakeRunner) {
  expect(await eventCount()).toBe(before.events);
  expect(await commandCount()).toBe(before.commands);
  expect(facts(r, before.from)).toHaveLength(0);
}
interface Snap {
  events: number;
  commands: number;
  from: number;
}
const snapshot = async (r: FakeRunner): Promise<Snap> => ({
  events: await eventCount(),
  commands: await commandCount(),
  from: r.received.length,
});

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  // organization A: the world's own project, repository and workstation
  rA = await w.connectRunner({ hello: false });
  rA.hello({
    repos: [{ remoteUrl: 'git@github.com:acme/toy.git', localPath: '/tmp/toy', headBranch: 'dev' }],
    runtimes: MOCK_RUNTIME,
    capabilities: [RELEASE_FACTS_CAPABILITY],
  });
  await rA.waitFor('welcome');
  await w.t.app.ctx.notifier.flush();

  // organization B: another user, their own organization, project and repository
  const otherOwner: Session = await w.t.userSession(uniqueEmail('other-org'));
  const created = await ok<any>(
    w.t.req('POST', '/api/projects', { cookie: otherOwner.cookie, body: { key: 'OTB', name: 'Other' } }),
    201,
  );
  const projB: string = created.project.id;
  const added = await ok<any>(
    w.t.req('POST', `/api/projects/${projB}/repos`, {
      cookie: otherOwner.cookie,
      body: { name: 'secret', remoteUrl: REMOTE_B },
    }),
    201,
  );
  repoB = added.repos[0].id;
  const ws = await pairWorkstation(w.t, otherOwner, 'other-box');
  wsB = ws.workstationId;
  rB = await FakeRunner.connect(w.baseUrl, ws.runnerToken);
  rB.hello({
    repos: [{ remoteUrl: REMOTE_B_SSH, localPath: '/tmp/secret', headBranch: 'dev' }],
    runtimes: MOCK_RUNTIME,
    capabilities: [RELEASE_FACTS_CAPABILITY],
  });
  await rB.waitFor('welcome');
  await w.t.app.ctx.notifier.flush();
  // the release facts would be queued (a working branch that differs from main), so "none sent" proves something
  await q(`UPDATE project_repos SET working_branch='dev', main_branch='main' WHERE id=ANY($1)`, [
    [w.repoId, repoB],
  ]);
});
afterAll(async () => {
  for (const r of [rA, rB, ...extra]) r.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  // the sync trigger of the release facts is throttled for 30 minutes after a row: start every case clean
  await q('DELETE FROM repo_release_facts WHERE project_repo_id = ANY($1)', [[w.repoId, repoB]]);
  await q('DELETE FROM repo_sync_status WHERE project_repo_id = ANY($1)', [[w.repoId, repoB]]);
  warn = vi.spyOn(w.t.app.ctx.log, 'warn');
  warn.mockClear();
});

describe('a report for a repository the workstation may not report on writes and sends nothing', () => {
  it("1: another organization's repository by repo.sync_status is refused and logged", async () => {
    await sendStatus(rB, repoB); // B's own report first: a row to leave unchanged
    const own = (await syncRows(wsB, repoB))[0];
    expect(own).toBeTruthy();
    await q('DELETE FROM repo_release_facts WHERE project_repo_id=$1', [repoB]);
    warn.mockClear();
    const before = await snapshot(rA);
    const wsA = w.workstationId;

    await sendStatus(rA, repoB);

    expect(await syncRows(wsA, repoB)).toHaveLength(0);
    expect((await syncRows(wsB, repoB))[0]).toEqual(own);
    expect(await factsRows(repoB)).toHaveLength(0);
    await expectUntouched(before, rA);
    expect(refusals()).toEqual([{ workstationId: wsA, repoId: repoB, check: 'not_held' }]);
    // the connection is still up: a following normal report of the same runner is stored
    await sendStatus(rA, w.repoId);
    expect(await syncRows(wsA, w.repoId)).toHaveLength(1);
  });

  it('2: the answer of a repo.sync command that names another repository is refused', async () => {
    const wsA = w.workstationId;
    const before = await snapshot(rA);
    await answerSync(rA, wsA, w.repoId, repoB);
    expect(await syncRows(wsA, repoB)).toHaveLength(0);
    expect(await factsRows(repoB)).toHaveLength(0);
    // one command (the repo.sync itself) was queued by this test; nothing else
    expect((await commandCount()) - before.commands).toBe(1);
    expect(facts(rA, before.from)).toHaveLength(0);
    expect(refusals()).toEqual([{ workstationId: wsA, repoId: repoB, check: 'not_the_command_repo' }]);
    expect(await syncRows(wsA, w.repoId)).toHaveLength(0);
  });

  it("3: a repo.sync command for another organization's repository is refused when answered", async () => {
    const wsA = w.workstationId;
    const before = await snapshot(rA);
    await answerSync(rA, wsA, repoB, repoB);
    expect(await syncRows(wsA, repoB)).toHaveLength(0);
    expect(await factsRows(repoB)).toHaveLength(0);
    expect((await commandCount()) - before.commands).toBe(1);
    expect(facts(rA, before.from)).toHaveLength(0);
    expect(refusals()).toEqual([{ workstationId: wsA, repoId: repoB, check: 'not_held' }]);
  });

  it('4: a member who is removed or only invited is refused, in the same organization', async () => {
    const m = await addMember(w, 'leaver');
    const rM = await connectMemberRunner(w, m);
    extra.push(rM);
    await q(`UPDATE workstation_capabilities SET capabilities=$2 WHERE workstation_id=$1`, [
      m.workstationId,
      [RELEASE_FACTS_CAPABILITY],
    ]);
    // while active the report is taken
    await sendStatus(rM, w.repoId);
    expect(await syncRows(m.workstationId, w.repoId)).toHaveLength(1);

    for (const state of ['removed', 'invited']) {
      await q('DELETE FROM repo_sync_status WHERE workstation_id=$1', [m.workstationId]);
      await q('DELETE FROM repo_release_facts WHERE project_repo_id=$1', [w.repoId]);
      await q(
        `UPDATE project_members SET status=$3 WHERE project_id=$1 AND user_id=(SELECT user_id FROM workstations WHERE id=$2)`,
        [w.projectId, m.workstationId, state],
      );
      warn.mockClear();
      const before = await snapshot(rM);
      await sendStatus(rM, w.repoId);
      expect(await syncRows(m.workstationId, w.repoId)).toHaveLength(0);
      expect(await factsRows(w.repoId)).toHaveLength(0);
      await expectUntouched(before, rM);
      expect(refusals()).toEqual([
        { workstationId: m.workstationId, repoId: w.repoId, check: 'not_active_member' },
      ]);
    }
  });

  it("5: a second workstation of the owner that holds no clone is refused for the project's repository", async () => {
    const second = await pairWorkstation(w.t, w.owner, 'second-box');
    const r2 = await FakeRunner.connect(w.baseUrl, second.runnerToken);
    extra.push(r2);
    r2.hello({ repos: [], runtimes: MOCK_RUNTIME, capabilities: [RELEASE_FACTS_CAPABILITY] });
    await r2.waitFor('welcome');
    await w.t.app.ctx.notifier.flush();
    warn.mockClear();
    const before = await snapshot(r2);

    await sendStatus(r2, w.repoId);

    expect(await syncRows(second.workstationId, w.repoId)).toHaveLength(0);
    expect(await factsRows(w.repoId)).toHaveLength(0);
    await expectUntouched(before, r2);
    expect(refusals()).toEqual([
      { workstationId: second.workstationId, repoId: w.repoId, check: 'not_held' },
    ]);
  });
});

describe('a normal report works as before', () => {
  it('6: the workstation that holds the repository stores the row and gets the release facts request (both entry points)', async () => {
    const wsA = w.workstationId;
    warn.mockClear();
    await sendStatus(rA, w.repoId);
    expect(await syncRows(wsA, w.repoId)).toHaveLength(1);
    const [f] = await factsRows(w.repoId);
    expect(f?.state).toBe('pending');
    expect(f?.workstation_id).toBe(wsA);
    await rA.waitFor('command', (c) => c.command === 'repo.release_facts', 5000);
    expect(refusals()).toEqual([]);

    // the command result path, with the repository the command named
    await q('DELETE FROM repo_sync_status WHERE workstation_id=$1', [wsA]);
    await q('DELETE FROM repo_release_facts WHERE project_repo_id=$1', [w.repoId]);
    await answerSync(rA, wsA, w.repoId, w.repoId);
    expect(await syncRows(wsA, w.repoId)).toHaveLength(1);
    expect((await factsRows(w.repoId))[0]?.workstation_id).toBe(wsA);
    expect(refusals()).toEqual([]);
  });

  it("7: positive control: B's workstation reports B's repository", async () => {
    await sendStatus(rB, repoB);
    expect(await syncRows(wsB, repoB)).toHaveLength(1);
    expect((await factsRows(repoB))[0]?.workstation_id).toBe(wsB);
  });
});
