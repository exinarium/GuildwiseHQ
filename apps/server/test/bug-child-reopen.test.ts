import { randomUUID } from 'node:crypto';
import { codeWorkflowV8, RETIRED_BUILTIN_WORKFLOW_KEYS, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveWorkflow } from '../src/catalogue/loader.ts';
import { CODE_BUGFIX_RETIRED_MIGRATION, migrateCodeBugfixRetired } from '../src/data-migrations/index.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * GWP-214: code-bugfix is retired. Its rows are deactivated by a data migration, the cards that ran on it still open and
 * show their history, and they cannot be reopened (they share their parent's branch: reopen the parent instead).
 */
let w: World;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const sys = { kind: 'system', id: null } as const;
const migrate = () =>
  migrateCodeBugfixRetired({
    pool: w.t.app.ctx.pool,
    store: w.t.app.ctx.store,
    clock: w.t.app.ctx.clock,
    log: () => {},
  } as never);

/** The old built-in `code-bugfix` row, as production still has it, active. */
async function registerOldBugfix(orgId: string | null, extendsKey?: string) {
  const id = randomUUID();
  const key = extendsKey ? 'code-bugfix-variant' : 'code-bugfix';
  const definition = {
    ...codeWorkflowV8,
    key,
    version: 1,
    ...(extendsKey ? { extends: { key: extendsKey, version: 1 } } : {}),
  };
  await w.t.app.ctx.store.append([
    {
      streamId: streamId.workflow(orgId, key),
      event: {
        type: 'WorkflowVersionRegistered',
        payload: {
          workflowVersionId: id,
          orgId,
          key,
          version: 1,
          name: 'Bug fix',
          definition,
          status: 'active',
        },
      },
      actor: sys,
      scope: { orgId, projectId: null, audience: orgId ? 'org' : 'system' } as never,
    },
  ]);
  return id;
}

describe('the retired code-bugfix workflow', () => {
  it('is a reserved key and is no longer registered at boot', async () => {
    expect(RETIRED_BUILTIN_WORKFLOW_KEYS).toContain('code-bugfix');
    expect(
      await q(`SELECT 1 FROM workflow_versions WHERE key='code-bugfix' AND status='active'`),
    ).toHaveLength(0);
  });

  it('the migration deactivates the built-in row and a variant of it; a second run does nothing', async () => {
    const builtin = await registerOldBugfix(null);
    const variant = await registerOldBugfix(w.owner.id, 'code-bugfix');
    expect(await resolveWorkflow(w.t.app.ctx.pool, w.owner.id, 'code-bugfix')).toBeTruthy();
    expect(await migrate()).toEqual({ deactivated: 2 });
    const rows = await q(`SELECT id, status FROM workflow_versions WHERE id = ANY($1::uuid[])`, [
      [builtin, variant],
    ]);
    expect(rows.map((r) => r.status)).toEqual(['superseded', 'superseded']);
    expect(await resolveWorkflow(w.t.app.ctx.pool, w.owner.id, 'code-bugfix')).toBeFalsy();
    expect(await migrate()).toBeNull();
    expect(
      (await q('SELECT 1 FROM data_migrations WHERE name=$1', [CODE_BUGFIX_RETIRED_MIGRATION])).length,
    ).toBe(1);
    // not offered by the catalogue any more
    const list = await ok<any>(w.t.req('GET', '/api/workflows', { cookie: w.owner.cookie }));
    expect(list.workflows.map((x: any) => x.definition.key)).not.toContain('code-bugfix');
  });

  it('a card pinned to it still opens with its history, and cannot be reopened', async () => {
    const wfId = (await q(`SELECT id FROM workflow_versions WHERE key='code-bugfix' AND org_id IS NULL`))[0]!
      .id;
    const card = await w.card({ title: 'Old bug child' });
    await q(`UPDATE cards SET workflow_version_id=$2, stage='done', status='done' WHERE id=$1`, [
      card.id,
      wfId,
    ]);
    const detail = await ok<any>(w.t.req('GET', `/api/cards/${card.id}`, { cookie: w.owner.cookie }));
    expect(detail.card?.ref ?? detail.ref).toBe(card.ref);
    const board = await w.t.req('GET', `/api/board?projectId=${w.projectId}`, { cookie: w.owner.cookie });
    expect(board.status).toBe(200);
    const re = await w.t.req('POST', `/api/cards/${card.id}/reopen`, {
      cookie: w.owner.cookie,
      body: { toStage: 'build', reason: 'it was needed' },
    });
    expect(re.status).toBe(409);
    expect(re.body.error.code).toBe('retired_workflow');
    expect(await q('SELECT status FROM cards WHERE id=$1', [card.id])).toMatchObject([{ status: 'done' }]);
  });
});
