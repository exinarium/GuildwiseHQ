import { CEO_ROLE_KEY, streamId } from '@aom/shared';
import { ceoHomeLostEvents } from '../ceo/provision.ts';
import { orgScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { connectHeld } from '../db/pool.ts';
import { one, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import type { DataMigrationEnv } from './orgs.ts';

/**
 * `ceo-home-repair-2026-12` (owner card 278): a CEO whose home computer was unlinked before pairing and unlinking took
 * care of the CEO stays on the removed computer, and its waiting messages never start. This gives such a CEO the
 * computer a pairing would have given it (the Owner's earliest active computer that serves the organization, paired after
 * the old one was unlinked), else the rule of a removed computer (the only other serving computer, else no home, said as
 * removed). The projection moves the waiting messages to the new home in the same append; the runner's hello starts them.
 *
 * Like `org-inboxes` it is not recorded as done: it runs on every boot, selects only CEOs on a computer that is not
 * active (outside simulation organizations), and appends nothing when there is none. A second run finds nothing.
 */
export const CEO_HOME_REPAIR_MIGRATION = 'ceo-home-repair-2026-12';
const LOCK_ID = 7362;

export async function migrateCeoHomeRepair(env: DataMigrationEnv): Promise<{ repaired: number }> {
  const { pool, store, clock, log } = env;
  const lock = await connectHeld(pool, 'data-migration ceo-home-repair');
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    const stranded = await rows<{ id: string; org_id: string; workstation_id: string }>(
      pool,
      `SELECT a.id, a.org_id, a.workstation_id
         FROM agents a JOIN organizations o ON o.id = a.org_id JOIN workstations w ON w.id = a.workstation_id
        WHERE a.role_key = $1 AND a.status <> 'retired' AND w.status <> 'active'
          AND NOT o.simulation AND w.simulation_org_id IS NULL
        ORDER BY a.id`,
      [CEO_ROLE_KEY],
    );
    let repaired = 0;
    for (const s of stranded) {
      const done = await withAppendTx(pool, async (tx) => {
        const a = await one(
          tx,
          `SELECT a.id, a.org_id, a.runtime, a.model, a.workstation_id, o.owner_user_id, w.unlinked_at
             FROM agents a JOIN organizations o ON o.id = a.org_id JOIN workstations w ON w.id = a.workstation_id
            WHERE a.id = $1 AND a.status <> 'retired' AND w.status <> 'active' FOR UPDATE OF a`,
          [s.id],
        );
        if (!a) return false;
        // what a pairing would have done: the Owner's first serving computer paired after the old one went away
        const paired = await one<{ id: string }>(
          tx,
          `SELECT w.id FROM workstations w
            WHERE w.user_id = $1 AND w.status = 'active' AND w.simulation_org_id IS NULL
              AND ($3::timestamptz IS NULL OR w.paired_at >= $3) AND ${wsServesOrgSql('w', '$2::uuid')}
            ORDER BY w.paired_at, w.id LIMIT 1`,
          [a.owner_user_id, a.org_id, a.unlinked_at ?? null],
        );
        const events: AppendInput[] = paired
          ? [
              {
                streamId: streamId.agent(a.id),
                event: {
                  type: 'AgentRehomed',
                  payload: {
                    agentId: a.id,
                    workstationId: paired.id,
                    fromWorkstationId: a.workstation_id,
                    runtime: a.runtime,
                    model: a.model,
                  },
                },
                actor: SYSTEM_ACTOR,
                scope: orgScope(a.org_id),
              },
            ]
          : await ceoHomeLostEvents(tx, { clock }, a.workstation_id, SYSTEM_ACTOR, { agentIds: [a.id] });
        if (events.length === 0) return false;
        await store.append(events, { tx });
        return true;
      });
      if (done) repaired++;
    }
    if (repaired) log(`${CEO_HOME_REPAIR_MIGRATION}: ${repaired} CEO(s) left a removed computer`);
    return { repaired };
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    lock.release();
  }
}
