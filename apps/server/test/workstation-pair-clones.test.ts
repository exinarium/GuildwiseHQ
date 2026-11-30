import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existingRepoCloneEvents } from '../src/commands/workstation-setup.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, pairWorkstation, type World } from './helpers/world.ts';

/**
 * card 22 (T22a): a repository added to a project BEFORE a workstation paired gets its `repo.clone` when the workstation
 * pairs (and on "Check again" when the row is missing). Never for a simulated workstation, an organization the
 * workstation does not work for, or a "create new" repository nobody has created yet.
 */
let w: World;
beforeAll(async () => {
  // createWorld adds the toy repository first, then pairs "Desk": the order of a new prod workstation
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });

const clonesFor = async (workstationId: string) =>
  (
    await q<{ payload: any }>(
      `SELECT payload FROM runner_commands WHERE workstation_id=$1 AND type='repo.clone' ORDER BY created_at`,
      [workstationId],
    )
  ).map((r) => r.payload);

describe('repo.clone for repositories that existed before the workstation paired', () => {
  it('pairing queues a clone of every existing project repository, recorded as Cloning', async () => {
    const desk = await clonesFor(w.workstationId);
    expect(desk.map((p) => p.repoId)).toEqual([w.repoId]);
    expect(desk[0]).toMatchObject({ projectId: w.projectId, remoteUrl: 'https://github.com/acme/toy.git' });

    const second = await ok<any>(
      owner('POST', `/api/projects/${w.projectId}/repos`, {
        name: 'cloud',
        remoteUrl: 'https://github.com/acme/cloud.git',
      }),
      201,
    );
    const cloudId = second.repos.find((r: any) => r.name === 'cloud').id;
    const laptop = await pairWorkstation(w.t, w.owner, 'Laptop');
    const queued = await clonesFor(laptop.workstationId);
    expect(queued.map((p) => p.repoId).sort()).toEqual([w.repoId, cloudId].sort());
    const rows = await q(`SELECT project_repo_id, state FROM repo_clones WHERE workstation_id=$1`, [
      laptop.workstationId,
    ]);
    expect(rows.map((r) => r.state)).toEqual(['cloning', 'cloning']);
  });

  it('a "create new" repository nobody created yet is not queued on a new workstation', async () => {
    await ok(
      owner('POST', `/api/projects/${w.projectId}/repos`, {
        name: 'brandnew',
        remoteUrl: 'https://github.com/acme/brandnew.git',
        create: { name: 'acme/brandnew', visibility: 'private' },
      }),
      201,
    );
    const later = await pairWorkstation(w.t, w.owner, 'Later');
    const names = (await clonesFor(later.workstationId)).map((p) => p.name);
    expect(names).not.toContain('brandnew');
    expect(names).toEqual(expect.arrayContaining(['toy', 'cloud']));
  });

  it('none for an organization the workstation does not work for, nor for a simulated workstation', async () => {
    const ws = await pairWorkstation(w.t, w.owner, 'Quiet');
    await q(`DELETE FROM repo_clones WHERE workstation_id=$1`, [ws.workstationId]);
    const user = (await q(`SELECT user_id FROM workstations WHERE id=$1`, [ws.workstationId]))[0]?.user_id;
    const run = (opts: { serves?: string[] }) =>
      withAppendTx(w.t.app.ctx.pool, (tx) => existingRepoCloneEvents(tx, ws.workstationId, user, opts));
    expect(await run({ serves: [randomUUID()] })).toEqual([]);
    expect(await run({ serves: [] })).toEqual([]);
    // the workstation's own serving rows: it works for the owner's organization
    expect((await run({})).length).toBeGreaterThan(0);
    await q(`UPDATE workstation_org_serving SET serving=false WHERE workstation_id=$1`, [ws.workstationId]);
    expect(await run({})).toEqual([]);
    await q(`UPDATE workstation_org_serving SET serving=true WHERE workstation_id=$1`, [ws.workstationId]);
    const org = (await q(`SELECT org_id FROM projects WHERE id=$1`, [w.projectId]))[0]?.org_id;
    await q(`UPDATE workstations SET simulation_org_id=$2 WHERE id=$1`, [ws.workstationId, org]);
    expect(await run({})).toEqual([]);
    await q(`UPDATE workstations SET simulation_org_id=NULL WHERE id=$1`, [ws.workstationId]);
  });

  it('"Check again" queues only the clones that are missing', async () => {
    const ws = await pairWorkstation(w.t, w.owner, 'Recheck');
    const before = await clonesFor(ws.workstationId);
    expect(before.length).toBeGreaterThanOrEqual(2);
    // the toy row is lost (a workstation that paired before this fix); the others stay
    await q(`DELETE FROM repo_clones WHERE workstation_id=$1 AND project_repo_id=$2`, [
      ws.workstationId,
      w.repoId,
    ]);
    await ok(owner('POST', `/api/projects/${w.projectId}/environment/check`));
    const after = await clonesFor(ws.workstationId);
    expect(after.length).toBe(before.length + 1);
    expect(after[after.length - 1]?.repoId).toBe(w.repoId);
    // a second press with every row present queues nothing new
    await ok(owner('POST', `/api/projects/${w.projectId}/environment/check`));
    expect((await clonesFor(ws.workstationId)).length).toBe(after.length);
  });
});
