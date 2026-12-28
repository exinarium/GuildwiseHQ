import { isDevopsRequestTerminal, streamId } from '@aom/shared';
import { orgScope, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, rows } from '../db/sql.ts';
import { ceoName } from '../push/ceo-name.ts';

/**
 * p3 (card 3, DESIGN B2): CEO notices that something later superseded close by themselves, so the owner's Desk and the
 * CEO's own view never keep a stale "Urgent". A notice closes ONLY when the owner acted on what it is about, or on an
 * explicit supersede of the same kind and the same subject; never on a timer, a state change elsewhere or another kind.
 * - rule 1: its `data.about` item is no longer open AND a user resolved it (`answered_by` set);
 * - rule 2: a `needs_you` notice (never `urgent`, never `task_done`) about a DevOps request (`data.request`) that was not
 *   finished when it was raised (stored `data.state`) and is finished now (done, failed or cancelled);
 * - rule 3 (a re-raise of the same full `once.key` with a new state) is done where the notice is raised (`notifyOwner`);
 * - rule 4 (the system's own offline / start-failed episode ended) is done where `ceoPass` ends the episode.
 * Every lookup is scoped to the organization: a missing or other-org target leaves the notice open.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type NoticeData = { kind?: unknown; about?: unknown; request?: unknown; state?: unknown };

/** Closes one open desk item of this organization (acknowledged, by the system) with the reason as its note. */
export async function closeNoticeItem(
  ctx: Ctx,
  orgId: string,
  deskItemId: string,
  why: string,
): Promise<boolean> {
  const open = await one<{ id: string; project_id: string | null }>(
    ctx.pool,
    `SELECT id, project_id FROM desk_items WHERE id=$1 AND org_id=$2 AND status='open'`,
    [deskItemId, orgId],
  );
  if (!open) return false;
  await ctx.store.append([
    {
      streamId: streamId.desk(open.id),
      event: {
        type: 'DeskItemResolved',
        payload: {
          deskItemId: open.id,
          resolution: 'acknowledged',
          note: `Closed by itself: ${why}`,
          by: { kind: 'system' },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: open.project_id ? projectScope(orgId, open.project_id) : orgScope(orgId),
    },
  ]);
  return true;
}

/** Rule 4: the open notice of a system episode (`offline`, `start_failed`) of this organization closes when it ends. */
export async function closeEpisodeNotice(
  ctx: Ctx,
  orgId: string,
  episode: 'offline' | 'start_failed',
): Promise<void> {
  const open = await rows<{ id: string }>(
    ctx.pool,
    `SELECT id FROM desk_items WHERE org_id=$1 AND subject_key=$2 AND status='open' AND subkind='ceo_notice'`,
    [orgId, `ceo_notice:urgent:${episode}`],
  );
  if (!open.length) return;
  const name = await ceoName(ctx.pool, orgId);
  const why = episode === 'offline' ? `${name} is running again` : `${name} started a shift again`;
  for (const o of open) await closeNoticeItem(ctx, orgId, o.id, why);
}

/** Rules 1 and 2 over every open CEO notice of the organization. Returns how many closed. */
export async function closeSupersededNotices(ctx: Ctx, orgId: string): Promise<number> {
  const open = await rows<{ id: string; data: NoticeData | null }>(
    ctx.pool,
    `SELECT id, data FROM desk_items WHERE org_id=$1 AND status='open' AND subkind='ceo_notice'`,
    [orgId],
  );
  let closed = 0;
  for (const n of open) {
    const d = n.data ?? {};
    // rule 1: the owner resolved the item it is about (a system, CEO or agent close leaves it open)
    if (typeof d.about === 'string' && UUID.test(d.about)) {
      const about = await one<{ status: string; answered_by: string | null }>(
        ctx.pool,
        `SELECT status, answered_by FROM desk_items WHERE id=$1 AND org_id=$2`,
        [d.about, orgId],
      );
      if (about && about.status !== 'open' && about.answered_by) {
        if (await closeNoticeItem(ctx, orgId, n.id, 'you resolved the item it was about')) closed++;
        continue;
      }
    }
    // rule 2: a pending-state reminder about a DevOps request that has ended since (decided by the stored state)
    if (
      d.kind === 'needs_you' &&
      typeof d.request === 'string' &&
      UUID.test(d.request) &&
      typeof d.state === 'string' &&
      !isDevopsRequestTerminal(d.state)
    ) {
      const req = await one<{ status: string }>(
        ctx.pool,
        `SELECT status FROM devops_requests WHERE id=$1 AND org_id=$2`,
        [d.request, orgId],
      );
      if (req && isDevopsRequestTerminal(req.status)) {
        if (await closeNoticeItem(ctx, orgId, n.id, `the DevOps request it was about is ${req.status}`))
          closed++;
      }
    }
  }
  return closed;
}
