import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, MOCK_RUNTIME, ok, pairWorkstation, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let orgVault: string;
let projectVault: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body: unknown = {}) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const rebuild = () => rebuildProjections(w.t.app.ctx.pool, w.t.app.ctx.store);

/** Every column of every row: the table as the rebuild must leave it. */
const rowsOf = (table: string, order: string) =>
  q(`SELECT to_jsonb(t) AS r FROM ${table} t ORDER BY ${order}`).then((x) => x.map((y) => y.r));
const vaultRows = () => rowsOf('workstation_vaults', 'workstation_id, vault_id');
const conflictItems = () =>
  q(
    `SELECT id, status FROM desk_items WHERE kind = 'escalation' AND subkind = 'vault_conflict' ORDER BY created_at, id`,
  );
const openConflictItems = () =>
  q(`SELECT id FROM desk_items WHERE subkind = 'vault_conflict' AND status = 'open' ORDER BY id`);
const row = async (ws: string, vault: string) =>
  (await q('SELECT * FROM workstation_vaults WHERE workstation_id = $1 AND vault_id = $2', [ws, vault]))[0];

/** A project vault for `projectId`: the one the server keeps for every project, or one registered now. */
async function vaultOf(projectId: string, remote: string): Promise<string> {
  const have = await q(`SELECT id FROM vaults WHERE kind = 'project' AND project_id = $1`, [projectId]);
  if (have[0]) return have[0].id as string;
  return (await ok<any>(owner('POST', '/api/vaults', { kind: 'project', projectId, remoteUrl: remote }), 201))
    .id as string;
}

async function conflict(runner: FakeRunner, vaultId: string, files: string[]) {
  const id = runner.send('vault.conflict', { vaultId, files });
  await runner.waitFor('ack', (f) => f.ackOf === id);
}

/** Reports status facts and waits until they are written. */
async function status(
  runner: FakeRunner,
  ws: string,
  vaultId: string,
  s: { lastPullAt: string; lastPushAt: string; localPath: string; noteCount: number; error?: string },
) {
  runner.send('vault.status', { vaultId, ...s });
  await until(
    async () => {
      const x = await row(ws, vaultId);
      return x?.note_count === s.noteCount && x?.local_path === s.localPath;
    },
    4000,
    'vault.status',
  );
}

describe('projections:rebuild after vault sync conflicts', () => {
  it('open conflict, mixed facts: every workstation_vaults row is the same after the rebuild; one open Desk item', async () => {
    orgVault = (
      await ok<any>(owner('POST', '/api/vaults', { kind: 'org', remoteUrl: 'git@x.test:o.git' }), 201)
    ).id;
    projectVault = await vaultOf(w.projectId, 'git@x.test:toy-vault.git');
    await status(r, w.workstationId, orgVault, {
      lastPullAt: '2026-12-01T10:00:00.000Z',
      lastPushAt: '2026-12-01T10:01:00.000Z',
      localPath: '/vaults/org',
      noteCount: 3,
    });
    await status(r, w.workstationId, projectVault, {
      lastPullAt: '2026-12-02T10:00:00.000Z',
      lastPushAt: '2026-12-02T10:01:00.000Z',
      localPath: '/vaults/toy',
      noteCount: 7,
    });
    await conflict(r, orgVault, ['projects/toy/PROJECT.md']);
    // facts the computer reported after the conflict: the replay alone knows none of them
    await status(r, w.workstationId, orgVault, {
      lastPullAt: '2026-12-03T10:00:00.000Z',
      lastPushAt: '2026-12-03T10:01:00.000Z',
      localPath: '/vaults/org-moved',
      noteCount: 11,
      error: 'paused: sync conflict',
    });
    const before = await vaultRows();
    const items = await conflictItems();
    expect(before.length).toBeGreaterThanOrEqual(2);
    const wv = await row(w.workstationId, orgVault);
    expect(wv).toMatchObject({ paused: true, conflict_files: ['projects/toy/PROJECT.md'], note_count: 11 });

    const res = await rebuild();

    // the replayed conflict row was overwritten by the saved one, not inserted twice
    expect(res.restore).toEqual(
      expect.arrayContaining([expect.objectContaining({ table: 'workstation_vaults', overwritten: 1 })]),
    );
    expect(await vaultRows()).toEqual(before);
    expect(await row(w.workstationId, orgVault)).toMatchObject({
      paused: true,
      local_path: '/vaults/org-moved',
      last_error: 'paused: sync conflict',
      note_count: 11,
    });
    expect(await row(w.workstationId, projectVault)).toMatchObject({
      local_path: '/vaults/toy',
      note_count: 7,
    });
    expect(await conflictItems()).toEqual(items);
    const open = await openConflictItems();
    expect(open).toEqual([{ id: wv!.desk_item_id }]);
  });

  it('resolved conflict: rows the same, still resolved, no Desk item opened or reopened', async () => {
    await ok(owner('POST', `/api/vaults/${orgVault}/resolve-conflict`, { workstationId: w.workstationId }));
    expect(await row(w.workstationId, orgVault)).toMatchObject({ paused: false, conflict_files: [] });
    expect(await openConflictItems()).toEqual([]);
    const before = await vaultRows();
    const items = await conflictItems();

    await rebuild();

    expect(await vaultRows()).toEqual(before);
    expect(await row(w.workstationId, orgVault)).toMatchObject({ paused: false, conflict_files: [] });
    expect(await openConflictItems()).toEqual([]);
    expect(await conflictItems()).toEqual(items);
  });

  it('a conflict of a vault whose project was deleted since: completes, rows the same, the vault stays gone', async () => {
    const gone = (await ok<any>(owner('POST', '/api/projects', { key: 'GONE', name: 'Gone' }), 201)).project
      .id as string;
    const vault = await vaultOf(gone, 'git@x.test:gone-vault.git');
    await conflict(r, vault, ['a.md']);
    expect(await row(w.workstationId, vault)).toMatchObject({ paused: true });
    await ok(owner('POST', `/api/projects/${gone}/archive`));
    await ok(owner('POST', `/api/projects/${gone}/delete`, { confirmKey: 'GONE' }));
    expect(await q('SELECT 1 FROM vaults WHERE id = $1', [vault])).toEqual([]);
    const before = await vaultRows();
    const items = await conflictItems();

    await rebuild();

    expect(await vaultRows()).toEqual(before);
    expect(await q('SELECT 1 FROM vaults WHERE id = $1', [vault])).toEqual([]);
    expect(await q('SELECT 1 FROM workstation_vaults WHERE vault_id = $1', [vault])).toEqual([]);
    expect(await q('SELECT 1 FROM projects WHERE id = $1', [gone])).toEqual([]);
    expect(await conflictItems()).toEqual(items);
  });

  it('a conflict of a workstation unlinked since: completes, rows the same, the workstation stays unlinked', async () => {
    const spare = await pairWorkstation(w.t, w.owner, 'Spare');
    const sr = await FakeRunner.connect(w.baseUrl, spare.runnerToken);
    sr.hello({ repos: [], runtimes: MOCK_RUNTIME });
    await sr.waitFor('welcome');
    await conflict(sr, orgVault, ['b.md']);
    expect(await row(spare.workstationId, orgVault)).toMatchObject({
      paused: true,
      conflict_files: ['b.md'],
    });
    sr.close();
    await ok(owner('POST', `/api/workstations/${spare.workstationId}/unlink`));
    const before = await vaultRows();
    const items = await conflictItems();
    const statusOf = async () =>
      (await q('SELECT status FROM workstations WHERE id = $1', [spare.workstationId]))[0]?.status;
    expect(await statusOf()).toBe('unlinked');

    await rebuild();

    expect(await vaultRows()).toEqual(before);
    expect(await statusOf()).toBe('unlinked');
    expect(await conflictItems()).toEqual(items);
    const listed = (await ok<any>(owner('GET', '/api/vaults'))).vaults.find((v: any) => v.id === orgVault);
    expect(listed.workstations.map((x: any) => x.workstationId)).not.toContain(spare.workstationId);
  });

  it('a second rebuild changes nothing', async () => {
    const before = await vaultRows();
    const items = await conflictItems();
    await rebuild();
    expect(await vaultRows()).toEqual(before);
    expect(await conflictItems()).toEqual(items);
  });
});
