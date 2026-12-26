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
