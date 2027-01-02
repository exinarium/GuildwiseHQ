import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Deleting a project removes the rows of its merge-check queue (entries, batches, base results, lanes) and leaves those
 * of another project as they were. The tables have no foreign keys, so the catalog guard of the project deletion cannot
 * see them: every table named merge_check_* is checked here. Needs the test database.
 */
let w: World;
let orgId: string;

beforeAll(async () => {
  w = await createWorld({ listen: false, env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id as string;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method as 'GET', url, { cookie: w.owner.cookie, ...(body ? { body } : {}) });
const newProject = async (key: string): Promise<string> =>
  (await ok<any>(owner('POST', '/api/projects', { key, name: key }), 201)).project.id;
const archiveAndDelete = async (id: string, key: string) => {
  await ok(owner('POST', `/api/projects/${id}/archive`));
  return owner('POST', `/api/projects/${id}/delete`, { confirmKey: key });
};

/** One row in each merge-check table for the project, as the projections write them. */
async function mergeCheckRows(projectId: string): Promise<void> {
  const repoId = randomUUID();
  const ws = randomUUID();
  const batchId = randomUUID();
  const entryId = randomUUID();
  await q(
    `INSERT INTO merge_check_entries (id, org_id, project_id, repo_id, branch, card_id, card_ref, workstation_id,
        card_sha, action, status, position, batch_id, queued_at)
     VALUES ($1,$2,$3,$4,'main',$5,'X-1',$6,$7,'merge','testing',1,$8,now())`,
    [entryId, orgId, projectId, repoId, randomUUID(), ws, 'a'.repeat(40), batchId],
  );
  await q(
    `INSERT INTO merge_check_batches (id, org_id, project_id, repo_id, branch, kind, entry_ids, card_ids,
        workstation_id, status, requested_at)
     VALUES ($1,$2,$3,$4,'main','cards',$5::uuid[],'{}'::uuid[],$6,'done',now())`,
    [batchId, orgId, projectId, repoId, [entryId], ws],
  );
  await q(
    `INSERT INTO merge_check_base_results (project_id, repo_id, branch, base_tree, suite_key, source_batch_id)
     VALUES ($1,$2,'main',$3,'server',$4)`,
    [projectId, repoId, 'e'.repeat(40), batchId],
  );
  await q(`INSERT INTO merge_check_lanes (project_id, repo_id, branch, armed) VALUES ($1,$2,'main',true)`, [
    projectId,
    repoId,
  ]);
}

const mergeCheckTables = async (): Promise<string[]> =>
  (
    await q(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name LIKE 'merge\\_check\\_%' ORDER BY table_name`,
    )
  ).map((r) => r.table_name as string);

const rowsOf = async (table: string, projectId: string) =>
  q(`SELECT * FROM ${table} WHERE project_id=$1 ORDER BY 1, 2, 3`, [projectId]);

describe('project delete: the merge-check queue', () => {
  it('leaves no merge_check_* row of the deleted project and keeps those of another project', async () => {
    const p1 = await newProject('MCD');
    const p2 = await newProject('MCK');
    await mergeCheckRows(p1);
    await mergeCheckRows(p2);
    const tables = await mergeCheckTables();
    expect(tables).toEqual(
      expect.arrayContaining([
        'merge_check_base_results',
        'merge_check_batches',
        'merge_check_entries',
        'merge_check_lanes',
      ]),
    );
    const before: Record<string, unknown[]> = {};
    for (const t of tables) {
      expect(await rowsOf(t, p1)).toHaveLength(1);
      before[t] = await rowsOf(t, p2);
    }

    expect((await archiveAndDelete(p1, 'MCD')).status).toBe(200);

    for (const t of tables) {
      expect(await rowsOf(t, p1), t).toHaveLength(0);
      expect(await rowsOf(t, p2), t).toEqual(before[t]);
    }
  });
});
