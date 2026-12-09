import { streamId } from '@aom/shared';
import { orgScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { connectHeld } from '../db/pool.ts';
import { exec, one, rows as selectRows } from '../db/sql.ts';
import type { AppendInput } from '../eventstore/types.ts';
import type { DataMigrationEnv } from './orgs.ts';

/**
 * `code-bugfix-retired-2026-12` (GWP-214): a failed test sends the card itself back to Build, so the internal `code-bugfix`
 * workflow is gone. Every active `code-bugfix` row (the built-in one and any organization variant of it) is deactivated
 * (`WorkflowVersionDeactivated`): no picker, key lookup or workflow list offers it any more, while the row and its stages
 * stay, so the cards that ran on it still open and show their history and version. Recorded once in `data_migrations`,
 * under an advisory lock; idempotent (a second run finds no active row); a projection rebuild reproduces it, it is all
 * events. `AOM_DATA_MIGRATIONS=false` skips it.
 */
export const CODE_BUGFIX_RETIRED_MIGRATION = 'code-bugfix-retired-2026-12';
const LOCK_ID = 7351;
const SYSTEM_SCOPE = { orgId: null, projectId: null, audience: 'system' } as const;

export interface CodeBugfixRetiredReport {
  deactivated: number;
}

export async function migrateCodeBugfixRetired(
  env: DataMigrationEnv,
): Promise<CodeBugfixRetiredReport | null> {
  const { pool, store, clock, log } = env;
  if (await one(pool, 'SELECT 1 FROM data_migrations WHERE name=$1', [CODE_BUGFIX_RETIRED_MIGRATION]))
    return null;
  const lock = await connectHeld(pool, 'data-migration code-bugfix-retired');
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    if (await one(pool, 'SELECT 1 FROM data_migrations WHERE name=$1', [CODE_BUGFIX_RETIRED_MIGRATION]))
      return null;
    const found = await selectRows<{ id: string; org_id: string | null; key: string }>(
      pool,
      `SELECT id, org_id, key FROM workflow_versions
        WHERE status = 'active' AND (key = 'code-bugfix' OR definition->'extends'->>'key' = 'code-bugfix')
        ORDER BY org_id NULLS FIRST, key, version`,
    );
    const events: AppendInput[] = found.map((r) => ({
      streamId: streamId.workflow(r.org_id, r.key),
      event: {
        type: 'WorkflowVersionDeactivated',
        payload: {
          workflowVersionId: r.id,
          reason:
            'code-bugfix is retired (GWP-214): test failures rework the card; pinned cards keep this version',
        },
      },
      actor: SYSTEM_ACTOR,
      scope: r.org_id ? orgScope(r.org_id) : SYSTEM_SCOPE,
    }));
    if (events.length) await store.append(events);
    const report: CodeBugfixRetiredReport = { deactivated: events.length };
    await exec(
      pool,
      `INSERT INTO data_migrations (name, completed_at, summary) VALUES ($1,$2,$3)
       ON CONFLICT (name) DO NOTHING`,
      [CODE_BUGFIX_RETIRED_MIGRATION, clock.now(), JSON.stringify(report)],
    );
    log(`${CODE_BUGFIX_RETIRED_MIGRATION}: ${report.deactivated} code-bugfix version(s) deactivated`);
    return report;
  } finally {
    try {
      await lock.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    } finally {
      lock.release();
    }
  }
}
