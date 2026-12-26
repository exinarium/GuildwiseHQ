import { normalizeRemoteUrl, type RunnerToServerOf } from '@aom/shared';
import { requestPrList } from '../commands/pr-only.ts';
import type { Ctx } from '../context.ts';
import { exec, rows } from '../db/sql.ts';
import type { RunnerConn } from '../runner-gateway/registry.ts';

/**
 * A git host webhook delivery, relayed to a runner, comes back as a hint: "something happened on owner/name". The
 * server never trusts its content. It only maps the name to the configured repositories of the integration's
 * organization and lists their pull requests now (the same list the 5-minute poll asks for), so a new or updated pull
 * request is picked up within seconds. The poll stays the fallback.
 */

/** One forced list per repository per this window: a burst of deliveries asks once. */
export const HINT_THROTTLE_MS = 10_000;

export type ForgeHintOutcome =
  | { kind: 'listed'; repoIds: string[] }
  | { kind: 'dropped'; reason: 'not_served' | 'unknown_repo' | 'ping' | 'throttled' };

const lastHint = new Map<string, number>();

/** Tests: forget the throttle. */
export function resetForgeHintThrottle(): void {
  lastHint.clear();
}

export async function onForgeHint(
  ctx: Ctx,
  conn: RunnerConn,
  msg: RunnerToServerOf<'relay.forge_hint'>,
): Promise<ForgeHintOutcome> {
  const orgId = ctx.services.webhookRelay.servedOrgOf(msg.integrationId, conn);
  if (!orgId) {
    ctx.log.info(
      { integrationId: msg.integrationId, workstationId: conn.workstationId },
      'forge hint dropped',
    );
    return { kind: 'dropped', reason: 'not_served' };
  }
  const remote = normalizeRemoteUrl(`https://github.com/${msg.repo}`);
  const repos = await rows(
    ctx.pool,
    `SELECT r.id FROM project_repos r JOIN projects p ON p.id = r.project_id
      WHERE p.org_id=$1 AND r.remote_url_normalized=$2 AND r.removed_at IS NULL AND p.status='active'`,
    [orgId, remote],
  );
  if (!repos.length) return { kind: 'dropped', reason: 'unknown_repo' };
  const now = ctx.clock.now();
  const ids = repos.map((r) => r.id as string);
  // the webhook is alive for these repositories (shown next to the pick-up settings)
  await exec(ctx.pool, 'UPDATE project_repos SET pr_review_webhook_at=$2 WHERE id = ANY($1::uuid[])', [
    ids,
    now,
  ]);
  if (msg.event === 'ping') return { kind: 'dropped', reason: 'ping' };
  const listed: string[] = [];
  for (const id of ids) {
    const last = lastHint.get(id);
    if (last !== undefined && now.getTime() - last < HINT_THROTTLE_MS) continue;
    lastHint.set(id, now.getTime());
    const r = await requestPrList(ctx, id, { force: true, reason: 'webhook' });
    if (r.queued) listed.push(id);
  }
  if (!listed.length) return { kind: 'dropped', reason: 'throttled' };
  return { kind: 'listed', repoIds: listed };
}
