import { effectiveScopes, PUBLIC_WEBHOOK_RETENTION_DAYS } from '@aom/shared';
import type { Ctx } from '../../context.ts';
import { exec, one, rows } from '../../db/sql.ts';
import { withTx } from '../../db/tx.ts';
import { type FeedKey, visiblePublicEvents } from './feed.ts';
import { sendDelivery } from './webhooks.ts';

const PAGE = 200;
const MAX_IN_FLIGHT = 8;
const LEASE_MS = 30_000;
let sending: Promise<void> | null = null;

/**
 * Fan-out: for every active subscription, one pending delivery per matching event after its own `last_seq`. DB only;
 * runs inside the scheduler pass. Never throws into the caller.
 */
export async function fanOutWebhooks(ctx: Ctx): Promise<number> {
  const subs = await rows(
    ctx.pool,
    `SELECT w.id FROM api_webhooks w WHERE w.status='active'
        AND w.last_seq < (SELECT COALESCE(max(seq),0) FROM events) ORDER BY w.last_seq`,
  );
  let created = 0;
  for (const s of subs) {
    for (let round = 0; round < 20; round++) {
      const more = await withTx(ctx.pool, async (tx) => {
        const w = await one(
          tx,
          `SELECT * FROM api_webhooks WHERE id=$1 AND status='active' FOR UPDATE SKIP LOCKED`,
          [s.id],
        );
        if (!w) return false;
        const k = await one(
          tx,
          `SELECT k.*, o.status AS org_status FROM org_api_keys k JOIN organizations o ON o.id=k.org_id WHERE k.id=$1`,
          [w.key_id],
        );
        const now = ctx.clock.now();
        if (!k || k.revoked_at || new Date(k.expires_at) <= now) {
          await exec(
            tx,
            `UPDATE api_webhooks SET status='disabled', disabled_reason='key_revoked', updated_at=$2 WHERE id=$1`,
            [w.id, now],
          );
          return false;
        }
        if (k.org_status !== 'trial' && k.org_status !== 'active') return false;
        const key: FeedKey = {
          orgId: k.org_id,
          projectIds: k.project_ids,
          operatorUserId: k.operator_user_id,
          effectiveScopes: [...effectiveScopes(k.scopes)],
        };
        const page = await visiblePublicEvents(tx, key, Number(w.last_seq), PAGE, {
          types: w.types,
          projectIds: w.project_ids,
        });
        for (const ev of page.events) {
          const dedupe =
            ev.type === 'desk.item_opened' || ev.type === 'desk.item_closed'
              ? `${ev.type}:${ev.subject.id}`
              : null;
          created += await exec(
            tx,
            `INSERT INTO api_webhook_deliveries (id, webhook_id, seq, event_id, type, dedupe_key, body, status, next_attempt_at, created_at)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6::jsonb, 'pending', $7, $7) ON CONFLICT DO NOTHING`,
            [w.id, ev.seq, ev.id, ev.type, dedupe, JSON.stringify(ev), now],
          );
        }
        await exec(tx, 'UPDATE api_webhooks SET last_seq=GREATEST(last_seq,$2) WHERE id=$1', [
          w.id,
          page.scannedTo,
        ]);
        return page.more;
      });
      if (!more) break;
    }
  }
  if (created > 0) kickWebhookSender(ctx);
  return created;
}

/** Claims due deliveries: one in flight per subscription, at most `slots` overall, leased so a crash re-runs them. */
async function claim(ctx: Ctx, slots: number): Promise<string[]> {
  const now = ctx.clock.now();
  const r = await rows(
    ctx.pool,
    `WITH cand AS (
        SELECT DISTINCT ON (d.webhook_id) d.id FROM api_webhook_deliveries d JOIN api_webhooks w ON w.id=d.webhook_id
         WHERE d.status='pending' AND d.next_attempt_at <= $1 AND (d.leased_until IS NULL OR d.leased_until < $1)
           AND w.status='active'
           AND NOT EXISTS (SELECT 1 FROM api_webhook_deliveries o WHERE o.webhook_id=d.webhook_id AND o.id<>d.id AND o.leased_until >= $1)
         ORDER BY d.webhook_id, d.seq NULLS FIRST, d.created_at),
      locked AS (
        SELECT d.id FROM api_webhook_deliveries d WHERE d.id IN (SELECT id FROM cand LIMIT $3) FOR UPDATE SKIP LOCKED)
     UPDATE api_webhook_deliveries SET leased_until=$2 WHERE id IN (SELECT id FROM locked) RETURNING id`,
    [now, new Date(now.getTime() + LEASE_MS), slots],
  );
  return r.map((x) => x.id as string);
}

/** One sender at a time per process; detached from the scheduler chain so a slow receiver holds nothing up. */
export function kickWebhookSender(ctx: Ctx): Promise<void> {
  if (sending) return sending;
  const run = (async () => {
    for (let i = 0; i < 50; i++) {
      const ids = await claim(ctx, MAX_IN_FLIGHT);
      if (ids.length === 0) break;
      await Promise.allSettled(
        ids.map((id) =>
          sendDelivery(ctx, id).catch((err) => ctx.log.error({ err }, 'webhook delivery failed')),
        ),
      );
    }
  })()
    .catch((err) => ctx.log.error({ err }, 'webhook sender failed'))
    .finally(() => {
      sending = null;
    });
  sending = run;
  return run;
}

/** Deliveries and attempts older than the retention go; a rotated-out secret goes after its day. */
export async function pruneApiWebhookDeliveries(ctx: Ctx): Promise<void> {
  const cutoff = new Date(ctx.clock.now().getTime() - PUBLIC_WEBHOOK_RETENTION_DAYS * 86_400_000);
  for (let i = 0; i < 50; i++) {
    const n = await exec(
      ctx.pool,
      `DELETE FROM api_webhook_deliveries WHERE id IN (SELECT id FROM api_webhook_deliveries WHERE created_at < $1 LIMIT 1000)`,
      [cutoff],
    );
    if (n < 1000) break;
  }
  await exec(
    ctx.pool,
    `UPDATE api_webhooks SET previous_secret_enc=NULL, previous_until=NULL WHERE previous_until IS NOT NULL AND previous_until < $1`,
    [ctx.clock.now()],
  );
}
