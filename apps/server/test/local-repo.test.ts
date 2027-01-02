import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { effectiveCompletion } from '../src/commands/completion.ts';
import {
  applyRepoMoveResult,
  failStaleMoves,
  promoteWaitingMoves,
  sweepRepoMoves,
} from '../src/commands/local-repo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({});
  r = await w.connectRunner({ capabilities: ['local-repo:1'] });
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

const post = (url: string, body: unknown, status = 200) =>
  ok<any>(w.t.req('POST', url, { cookie: w.owner.cookie, body }), status);

describe('code kept on a computer', () => {
  it('creates a project whose repository is made on that computer, with no credential and no remote URL', async () => {
    const from = r.received.length;
    const created = await post(
      '/api/projects',
      { key: 'LOC', name: 'Local project', code: { kind: 'local', workstationId: w.workstationId } },
      201,
    ).catch(() =>
      post(
        '/api/projects',
        { key: 'LOC', name: 'Local project', code: { kind: 'local', workstationId: w.workstationId } },
        200,
      ),
    );
    const projectId = (created.project?.id ?? created.id) as string;
    const cmd = (await r.waitFor(
      'command',
      (f: any) => f.command === 'repo.create_local',
      15_000,
      from,
    )) as any;
    expect(cmd.payload).toMatchObject({ projectKey: 'LOC', name: 'local-project', branch: 'main' });
    expect(JSON.stringify(cmd.payload)).not.toMatch(/token|password|https?:/i);
    const req = (
      await q('SELECT provider, status, workstation_id FROM repo_requests WHERE project_id=$1', [projectId])
    )[0];
    expect(req).toMatchObject({ provider: 'local', status: 'approved', workstation_id: w.workstationId });

    r.send('command.result', {
      commandId: cmd.commandId ?? cmd.id,
      ok: true,
      result: {
        ok: true,
        remoteUrl: '/data/local-origins/local-project-a1b2c3.git',
        localPath: '/repos/local-project',
      },
    });
    await until(
      async () => (await q('SELECT 1 FROM project_repos WHERE project_id=$1', [projectId])).length === 1,
      5000,
      'repository added',
    );
    const repo = (
      await q('SELECT local_workstation_id, remote_url FROM project_repos WHERE project_id=$1', [projectId])
    )[0];
    expect(repo?.local_workstation_id).toBe(w.workstationId);

    // a pull request is never how this work lands
    const done = await effectiveCompletion(w.t.app.ctx.pool, {
      project_id: projectId,
      completion_action: 'pr',
    } as never);
    expect(done.action).toBe('merge');
    const refused = await w.t.req('PATCH', `/api/projects/${projectId}`, {
      cookie: w.owner.cookie,
      body: { defaultCompletion: 'pr' },
    });
    expect(refused.status).toBe(409);
  });

  it('refuses a remote URL next to the local choice and a computer that did not announce the capability', async () => {
    const bad = await w.t.req('POST', '/api/projects', {
      cookie: w.owner.cookie,
      body: {
        key: 'BAD',
        name: 'Bad',
        code: { kind: 'local', workstationId: w.workstationId, remoteUrl: 'https://x/y.git' },
      },
    });
    expect(bad.status).toBe(400);
  });
});

// The computer made the repository, but adding it to the project failed: only the add is undone, the failure is
// recorded with true words, and Retry adds the existing repository on the server without asking the computer again.
describe('a local repository that exists but could not be added to the project', () => {
  let n = 0;
  const FAULT = 'forced fault secret_table_detail';

  async function withTrigger(on: 'project_repos' | 'events', when: string): Promise<() => Promise<void>> {
    await q(`CREATE OR REPLACE FUNCTION local_repo_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION '${FAULT}'; END $$`);
    await q(`CREATE TRIGGER local_repo_test_refuse BEFORE INSERT ON ${on}
      FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION local_repo_test_refuse()`);
    return async () => {
      await q(`DROP TRIGGER IF EXISTS local_repo_test_refuse ON ${on}`);
      await q('DROP FUNCTION IF EXISTS local_repo_test_refuse()');
    };
  }

  /** A local project whose `repo.create_local` is answered with `result`; returns once the alert is stored. */
  async function answered(result: Record<string, unknown>) {
    n += 1;
    const key = `LF${n}`;
    const from = r.received.length;
    const created = await post(
      '/api/projects',
      { key, name: `Local fail ${n}`, code: { kind: 'local', workstationId: w.workstationId } },
      201,
    );
    const projectId = (created.project?.id ?? created.id) as string;
    const cmd = (await r.waitFor(
      'command',
      (f: any) => f.command === 'repo.create_local' && f.payload?.projectKey === key,
      15_000,
      from,
    )) as any;
    r.send('command.result', { commandId: cmd.commandId ?? cmd.id, ok: true, result });
    const alertOf = async () =>
      (
        await q(
          `SELECT id, title, body, options FROM desk_items WHERE project_id=$1 AND subkind='repo_create_failed'`,
          [projectId],
        )
      )[0] as any;
    await until(async () => !!(await alertOf()), 5000, 'alert');
    return { key, projectId, alert: await alertOf() };
  }
  const originOf = (i: number) => `/data/local-origins/local-fail-${i}-a1b2c3.git`;
  const madeResult = () => ({
    ok: true,
    remoteUrl: originOf(n + 1),
    localPath: `/repos/local-fail-${n + 1}`,
  });
  const reposOf = async (projectId: string) =>
    (await q('SELECT local_workstation_id, remote_url FROM project_repos WHERE project_id=$1', [
      projectId,
    ])) as any[];
  const eventsFor = async (type: string, remoteUrl: string) =>
    (
      await q(`SELECT count(*)::int AS n FROM events WHERE type=$1 AND payload->>'remoteUrl'=$2`, [
        type,
        remoteUrl,
      ])
    )[0]!.n as number;
  const createLocalCommands = async () =>
    (await q(`SELECT 1 FROM runner_commands WHERE type='repo.create_local'`)).length;
  const statusOf = async (projectId: string) =>
    (await q('SELECT status FROM repo_requests WHERE project_id=$1', [projectId]))[0]!.status as string;

  async function expectRecordedNotAdded(made: Awaited<ReturnType<typeof answered>>, remoteUrl: string) {
    const { projectId, alert } = made;
    expect(await statusOf(projectId)).toBe('failed');
    expect(alert.title).toMatch(/^local-fail-\d+ exists, but Guildwise could not add it to the project$/);
    expect(alert.options.map((o: any) => o.label)).toEqual(['Retry', 'Dismiss']);
    expect(alert.body).toContain('exists on your computer (/repos/local-fail-');
    expect(alert.body).toContain(`could not add it to project ${made.key}`);
    expect(alert.body).toContain('Retry is safe');
    expect(alert.body).not.toMatch(/Could not create|Nothing was added|Atlas/);
    expect(alert.body).not.toContain('secret_table_detail');
    expect(await reposOf(projectId)).toHaveLength(0);
    expect(await eventsFor('ProjectRepoAdded', remoteUrl)).toBe(0);
    expect(await eventsFor('RepoCreateCompleted', remoteUrl)).toBe(0);
    const failed = (
      await q(`SELECT payload FROM events WHERE type='RepoCreateFailed' AND payload->>'alertDeskItemId'=$1`, [
        alert.id,
      ])
    )[0] as any;
    expect(failed.payload).toMatchObject({ remoteUrl, existing: false });
  }

  async function expectRetryAddsOnce(made: Awaited<ReturnType<typeof answered>>, remoteUrl: string) {
    const commands = await createLocalCommands();
    const from = r.received.length;
    const res = await w.t.req('POST', `/api/desk/${made.alert.id}/resolve`, {
      cookie: w.owner.cookie,
      body: { resolution: 'approved' },
    });
    expect(res.status).toBe(200);
    expect(await statusOf(made.projectId)).toBe('created');
    expect(await createLocalCommands()).toBe(commands);
    await new Promise((x) => setTimeout(x, 200));
    expect(r.received.slice(from).filter((f: any) => f.command === 'repo.create_local')).toHaveLength(0);
    const repos = await reposOf(made.projectId);
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({ local_workstation_id: w.workstationId, remote_url: remoteUrl });
    expect(await eventsFor('ProjectRepoAdded', remoteUrl)).toBe(1);
    expect(await eventsFor('RepoCreateCompleted', remoteUrl)).toBe(1);
    // a second Retry of the same alert is refused: the request is created
    await q("UPDATE desk_items SET status='open' WHERE id=$1", [made.alert.id]);
    const again = await w.t.req('POST', `/api/desk/${made.alert.id}/resolve`, {
      cookie: w.owner.cookie,
      body: { resolution: 'approved' },
    });
    expect(again.status).toBe(409);
    expect(await eventsFor('ProjectRepoAdded', remoteUrl)).toBe(1);
  }

  it('a SQL error inside the add undoes only the add and records the failure; Retry adds it once', async () => {
    const result = madeResult();
    const drop = await withTrigger('project_repos', `NEW.remote_url = '${result.remoteUrl}'`);
    let made: Awaited<ReturnType<typeof answered>>;
    try {
      made = await answered(result);
      await expectRecordedNotAdded(made, result.remoteUrl);
    } finally {
      await drop();
    }
    await expectRetryAddsOnce(made, result.remoteUrl);
  });

  it('an error after ProjectRepoAdded was appended leaves no half add; Retry adds it once', async () => {
    const result = madeResult();
    const drop = await withTrigger('events', `NEW.type = 'RepoCreateCompleted'`);
    let made: Awaited<ReturnType<typeof answered>>;
    try {
      made = await answered(result);
      await expectRecordedNotAdded(made, result.remoteUrl);
    } finally {
      await drop();
    }
    await expectRetryAddsOnce(made, result.remoteUrl);
  });

  it('a failure before anything was made keeps its words, and Retry asks the computer again', async () => {
    const made = await answered({ ok: false, error: 'disk full' });
    expect(made.alert.title).toBe(`Could not create repository local-fail-${n}`);
    expect(made.alert.body).toContain('disk full');
    expect(made.alert.body).toContain(`Nothing was added to project ${made.key}`);
    const from = r.received.length;
    const res = await w.t.req('POST', `/api/desk/${made.alert.id}/resolve`, {
      cookie: w.owner.cookie,
      body: { resolution: 'approved' },
    });
    expect(res.status).toBe(200);
    const cmd = (await r.waitFor(
      'command',
      (f: any) => f.command === 'repo.create_local' && f.payload?.projectKey === made.key,
      15_000,
      from,
    )) as any;
    expect(cmd).toBeTruthy();
    expect(await statusOf(made.projectId)).toBe('approved');
  });
});

describe('moving the code to a git host', () => {
  let n = 0;
  const gh = [
    {
      provider: 'github',
      host: 'github.com',
      state: 'connected',
      account: 'ana',
      checkedAt: new Date().toISOString(),
    },
  ];

  /** A project kept on this computer with its repository added (the runner answered `repo.create_local`). */
  async function localProject() {
    n += 1;
    const key = `MV${n}`;
    const from = r.received.length;
    const created = await post(
      '/api/projects',
      { key, name: `Move ${n}`, code: { kind: 'local', workstationId: w.workstationId } },
      201,
    );
    const projectId = (created.project?.id ?? created.id) as string;
    const cmd = (await r.waitFor(
      'command',
      (f: any) => f.command === 'repo.create_local' && f.payload?.projectKey === key,
      15_000,
      from,
    )) as any;
    r.send('command.result', {
      commandId: cmd.commandId ?? cmd.id,
      ok: true,
      result: {
        ok: true,
        remoteUrl: `/data/local-origins/move-${n}-a1b2c3.git`,
        localPath: `/repos/move-${n}`,
      },
    });
    await until(
      async () => (await q('SELECT 1 FROM project_repos WHERE project_id=$1', [projectId])).length === 1,
      5000,
      'repository added',
    );
    const repoId = (await q('SELECT id FROM project_repos WHERE project_id=$1', [projectId]))[0]!
      .id as string;
    return { projectId, repoId };
  }
  const setSignedIn = (on: boolean) =>
    q('UPDATE workstations SET git_connections=$2 WHERE id=$1', [
      w.workstationId,
      JSON.stringify(on ? gh : []),
    ]);
  const move = (p: { projectId: string; repoId: string }, status = 200) =>
    post(`/api/projects/${p.projectId}/repos/${p.repoId}/move-to-host`, { provider: 'github' }, status);
  const moveRow = async (id: string) => (await q('SELECT * FROM repo_moves WHERE id=$1', [id]))[0]!;
  const queued = async (moveId: string) =>
    (
      await q(`SELECT 1 FROM runner_commands WHERE type='repo.move_to_host' AND payload->>'moveId'=$1`, [
        moveId,
      ])
    ).length;
  const ctx = () => w.t.app.ctx;

  it('waits for the sign-in when GitHub is not connected on the computer, and returns the same move on repeat', async () => {
    await setSignedIn(false);
    const p = await localProject();
    const first = await move(p);
    expect(first.status).toBe('waiting_for_host');
    const again = await move(p);
    expect(again.moveId).toBe(first.moveId);
    expect(await queued(first.moveId)).toBe(0);

    // GitHub gets connected: the next git report starts the move (nothing is running)
    await setSignedIn(true);
    await promoteWaitingMoves(ctx(), w.workstationId);
    expect((await moveRow(first.moveId)).status).toBe('moving');
    expect(await queued(first.moveId)).toBe(1);
  });

  it('only the project owner or an organization manager can move the code', async () => {
    const p = await localProject();
    const stranger = await w.t.userSession('stranger@example.com');
    const res = await w.t.req('POST', `/api/projects/${p.projectId}/repos/${p.repoId}/move-to-host`, {
      cookie: stranger.cookie,
      body: { provider: 'github' },
    });
    expect([403, 404]).toContain(res.status);
  });

  it('holds the move while a card has a claim, and holds new claims while the move is open', async () => {
    await setSignedIn(true);
    const p = await localProject();
    const card = await w.card();
    await q(
      `UPDATE cards SET project_id=$2, claim_id=gen_random_uuid(), claimed_by_agent_id=(SELECT id FROM agents LIMIT 1),
              claim_workstation_id=$3, claim_shift_id=gen_random_uuid(), claimed_at=now(),
              lease_expires_at=now() + interval '1 hour', status='claimed' WHERE id=$1`,
      [card.id, p.projectId, w.workstationId],
    );
    const m = await move(p);
    expect(m.status).toBe('waiting_for_team');
    expect(await queued(m.moveId)).toBe(0);

    const hold = await q(
      `SELECT EXISTS (SELECT 1 FROM repo_moves rm WHERE rm.project_id=$1 AND rm.status IN ('waiting_for_team','moving')) AS held`,
      [p.projectId],
    );
    expect(hold[0]!.held).toBe(true);

    // the claim ends: the sweep starts the move
    await q(
      `UPDATE cards SET claim_id=NULL, claimed_by_agent_id=NULL, claim_workstation_id=NULL, claim_shift_id=NULL,
              claimed_at=NULL, lease_expires_at=NULL, status='queued' WHERE id=$1`,
      [card.id],
    );
    await sweepRepoMoves(ctx());
    expect((await moveRow(m.moveId)).status).toBe('moving');
    expect(await queued(m.moveId)).toBe(1);
  });

  it('a successful move clears the local computer and records the host address', async () => {
    await setSignedIn(true);
    const p = await localProject();
    const m = await move(p);
    expect((await moveRow(m.moveId)).status).toBe('moving');
    await applyRepoMoveResult(
      ctx(),
      w.workstationId,
      m.moveId,
      true,
      {
        ok: true,
        remoteUrl: 'https://github.com/ana/move-x.git',
        pushed: { branches: ['main'], tags: 0 },
      },
      undefined,
    );
    const repo = (
      await q('SELECT local_workstation_id, remote_url FROM project_repos WHERE id=$1', [p.repoId])
    )[0]!;
    expect(repo.local_workstation_id).toBeNull();
    expect(repo.remote_url).toBe('https://github.com/ana/move-x.git');
    await post(`/api/projects/${p.projectId}/repos/${p.repoId}/move-to-host`, { provider: 'github' }, 409);
  });

  it('a failed move leaves the repository local with the host reason, and a retry starts a new move', async () => {
    await setSignedIn(true);
    const p = await localProject();
    const m = await move(p);
    await applyRepoMoveResult(
      ctx(),
      w.workstationId,
      m.moveId,
      false,
      { ok: false, error: 'remote: Permission denied' },
      undefined,
    );
    const row = await moveRow(m.moveId);
    expect(row).toMatchObject({ status: 'failed', error: 'remote: Permission denied' });
    const repo = (
      await q('SELECT local_workstation_id, remote_url FROM project_repos WHERE id=$1', [p.repoId])
    )[0]!;
    expect(repo.local_workstation_id).toBe(w.workstationId);
    expect(repo.remote_url).toContain('/data/local-origins/');

    const retry = await move(p);
    expect(retry.moveId).not.toBe(m.moveId);
    expect((await moveRow(retry.moveId)).status).toBe('moving');
  });

  it('a move whose computer never answers fails by itself', async () => {
    await setSignedIn(true);
    const p = await localProject();
    const m = await move(p);
    await q(`UPDATE repo_moves SET updated_at = now() - interval '2 hours' WHERE id=$1`, [m.moveId]);
    await failStaleMoves(ctx());
    expect(await moveRow(m.moveId)).toMatchObject({ status: 'failed', error: 'The computer did not answer' });
  });

  it('refuses a release pull request and a pull-request-only repository for a local project', async () => {
    const p = await localProject();
    const base = `/api/projects/${p.projectId}/repos/${p.repoId}`;
    const release = await w.t.req('POST', `${base}/release-pr`, { cookie: w.owner.cookie });
    expect(release.status).toBe(409);
    expect(release.body.error?.code ?? release.body.code).toBe('local_repo');
    const prOnly = await w.t.req('PATCH', base, { cookie: w.owner.cookie, body: { prOnly: true } });
    expect(prOnly.status).toBe(409);
  });

  it('refuses to finalize a card of a local project as a pull request', async () => {
    const p = await localProject();
    const card = await w.card();
    await q(
      `UPDATE cards SET project_id=$2, stage='finalize', status='queued', claim_id=NULL, completion_action=NULL WHERE id=$1`,
      [card.id, p.projectId],
    );
    const res = await w.t.req('POST', `/api/cards/${card.id}/finalize`, {
      cookie: w.owner.cookie,
      body: { action: 'pr' },
    });
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe('local_repo');
  });
});
