import { ORG_FACTS_CAPABILITY, type OrgFactsWire } from '@aom/shared';
import { setupOffersFor } from '../commands/setup-offers.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { withTx } from '../db/tx.ts';
import { enqueueRunnerCommand } from './commands-queue.ts';

/**
 * The hello values (setup offers) of every organisation the workstation serves, cut to the five the runner may
 * refresh: organisation name, role, DevOps helper, involvement level and CEO name. One source with `welcome`, so the
 * two can never differ.
 */
export async function orgFactsFor(db: Queryable, workstationId: string): Promise<OrgFactsWire> {
  const { orgs } = await setupOffersFor(db, workstationId);
  return {
    orgs: orgs.map((o) => ({
      orgId: o.orgId,
      orgName: o.orgName,
      role: o.role,
      ...(o.devopsAgentId ? { devopsAgentId: o.devopsAgentId } : {}),
      ...(o.devopsAgentName ? { devopsAgentName: o.devopsAgentName } : {}),
      ...(o.involvement ? { involvementLevel: o.involvement.level } : {}),
      ...(o.ceoName ? { ceoName: o.ceoName } : {}),
    })),
  };
}

/** Whether the workstation's runner applies `org.facts` (it announced `org-facts:1`); null when it never connected. */
export async function runnerAppliesOrgFacts(db: Queryable, workstationId: string): Promise<boolean | null> {
  const r = await one(db, 'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1', [
    workstationId,
  ]);
  return r ? ((r.capabilities ?? []) as string[]).includes(ORG_FACTS_CAPABILITY) : null;
}

/** Whether an `org.facts` command still waits for the workstation. */
export async function orgFactsWaiting(db: Queryable, workstationId: string): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 AS x FROM runner_commands WHERE workstation_id=$1 AND type='org.facts' AND status IN ('pending','sent') LIMIT 1`,
    [workstationId],
  ));
}

/** Replaces a waiting `org.facts` of the workstation with one holding the values of now (latest wins, one waiting at most). */
export async function queueOrgFacts(ctx: Pick<Ctx, 'pool'>, workstationId: string): Promise<void> {
  await withTx(ctx.pool, async (tx) => {
    // serialises two changes soon after each other (or two server instances)
    await one(tx, 'SELECT 1 AS x FROM workstations WHERE id=$1 FOR UPDATE', [workstationId]);
    await exec(
      tx,
      `UPDATE runner_commands SET status='failed', last_error='superseded' WHERE workstation_id=$1 AND type='org.facts' AND status IN ('pending','sent')`,
      [workstationId],
    );
    await enqueueRunnerCommand(tx, workstationId, 'org.facts', await orgFactsFor(tx, workstationId));
  });
}

/**
 * Every active computer that serves the organisation and whose runner announced `org-facts:1` gets the current values:
 * delivered at once when connected, queued while away. An older runner gets nothing and keeps the values of its hello.
 */
export async function pushOrgFacts(ctx: Ctx, orgId: string): Promise<void> {
  const ws = await rows<{ workstation_id: string }>(
    ctx.pool,
    `SELECT s.workstation_id FROM workstation_org_serving s
       JOIN workstations w ON w.id = s.workstation_id AND w.status = 'active'
      WHERE s.org_id=$1 AND s.serving`,
    [orgId],
  );
  for (const { workstation_id: id } of ws) {
    if (!(await runnerAppliesOrgFacts(ctx.pool, id))) continue;
    await queueOrgFacts(ctx, id);
    if (ctx.services.runners.get(id))
      void Promise.resolve(ctx.services.gateway.deliverPending(id)).catch(() => undefined);
  }
}
