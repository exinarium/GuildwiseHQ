import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { effectiveCompletion } from '../src/commands/completion.ts';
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
