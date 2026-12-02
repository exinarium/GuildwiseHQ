import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registeredReposOf } from '../src/runner-gateway/brief.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld({});
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

/** GWP-6: the DevOps shift carries the registered remote of the project repositories cloned on the workstation. */
describe('registeredReposOf', () => {
  it('lists the workstation project repositories with their raw remote, without removed ones', async () => {
    await q(
      `INSERT INTO workstation_repos (workstation_id, project_repo_id, local_path, reported_at)
       VALUES ($1, $2, '/tmp/toy', now()) ON CONFLICT DO NOTHING`,
      [w.workstationId, w.repoId],
    );
    const [row] = await q('SELECT * FROM project_repos WHERE id=$1', [w.repoId]);
    const listed = await registeredReposOf(w.t.app.ctx.pool, w.workstationId);
    expect(listed.map((r) => r.repoId)).toContain(w.repoId);
    const mine = listed.find((r) => r.repoId === w.repoId);
    expect(mine?.remoteUrlNormalized).toBe(row?.remote_url_normalized);
    expect(mine?.remoteUrl).not.toMatch(/:[^/@]*@/);
    // none for another workstation
    expect(await registeredReposOf(w.t.app.ctx.pool, '019e3f6a-7b1c-7a2d-8c3e-0123456789ff')).toEqual([]);
    await q('UPDATE project_repos SET removed_at = now() WHERE id=$1', [w.repoId]);
    expect((await registeredReposOf(w.t.app.ctx.pool, w.workstationId)).map((r) => r.repoId)).not.toContain(
      w.repoId,
    );
    await q('UPDATE project_repos SET removed_at = NULL WHERE id=$1', [w.repoId]);
  });
});
