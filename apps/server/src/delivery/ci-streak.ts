import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { cardMessage, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';

/**
 * The failing CI streak of an environment: opened when a held deploy first fails CI, kept while it fails or a newer
 * commit is being checked, closed when CI passes again or no deploy waits any more. It outlives an acknowledged Desk
 * item, so the fix card of a streak is never lost (and never made twice).
 */

const lockKey = (projectId: string, env: string) => `ci_streak:${projectId}:${env}`;

/** Live fix cards (not cancelled) of a streak, oldest first. */
export async function liveFixCards(
  db: Queryable,
  streakId: string,
): Promise<Array<{ id: string; ref: string; title: string; status: string; repoId: string | null }>> {
  const list = await rows(
    db,
    `SELECT c.id, c.ref, c.title, c.status, f.repo_id FROM ci_fix_cards f JOIN cards c ON c.id = f.card_id
      WHERE f.streak_id=$1 AND c.status <> 'cancelled' ORDER BY f.created_at, c.ref`,
    [streakId],
  );
  return list.map((c) => ({
    id: c.id,
    ref: String(c.ref),
    title: String(c.title ?? ''),
    status: String(c.status),
    repoId: c.repo_id ?? null,
  }));
}

/** Opens the streak of an environment if none is open, and keeps its Desk item id current. */
export async function ensureCiStreak(
  ctx: Ctx,
  p: { orgId: string; projectId: string; env: string; deskItemId: string | null },
): Promise<string> {
  return withAppendTx(ctx.pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey(p.projectId, p.env)]);
    const open = await one(
      tx,
      `SELECT streak_id, desk_item_id FROM ci_streaks WHERE project_id=$1 AND env=$2 AND closed_at IS NULL`,
      [p.projectId, p.env],
    );
    const scope = projectScope(p.orgId, p.projectId);
    if (open) {
      if (p.deskItemId && open.desk_item_id !== p.deskItemId)
        await ctx.store.append(
          [
            {
              streamId: streamId.project(p.projectId),
              event: {
                type: 'CiStreakDeskItemChanged',
                payload: {
                  streakId: open.streak_id,
                  orgId: p.orgId,
                  projectId: p.projectId,
                  deskItemId: p.deskItemId,
                },
              },
              actor: SYSTEM_ACTOR,
              scope,
            },
          ],
          { tx },
        );
      return String(open.streak_id);
    }
    // a streak that ended only because its held deploy was dropped hands its live fix cards to the next one
    const prev = await one(
      tx,
      `SELECT streak_id, close_reason FROM ci_streaks WHERE project_id=$1 AND env=$2 ORDER BY opened_at DESC LIMIT 1`,
      [p.projectId, p.env],
    );
    const carried =
      prev?.close_reason === 'hold_gone'
        ? (await liveFixCards(tx, prev.streak_id))
            .filter((c) => c.status !== 'done')
            .map((c) => ({ cardId: c.id, repoId: c.repoId }))
        : [];
    const id = randomUUID();
    await ctx.store.append(
      [
        {
          streamId: streamId.project(p.projectId),
          event: {
            type: 'CiStreakOpened',
            payload: {
              streakId: id,
              orgId: p.orgId,
              projectId: p.projectId,
              env: p.env,
              deskItemId: p.deskItemId,
              carriedFixCards: carried,
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
      ],
      { tx },
    );
    return id;
  });
}

/**
 * Closes the open streak of an environment. Returns the refs of its live fix cards (for the Desk item's close note);
 * on a pass each of them gets one comment.
 */
export async function closeCiStreak(
  ctx: Ctx,
  p: { projectId: string; env: string; reason: 'passed' | 'hold_gone'; passText?: string | undefined },
): Promise<string[]> {
  const cards = await withAppendTx(ctx.pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey(p.projectId, p.env)]);
    const open = await one(
      tx,
      `SELECT s.streak_id, p.org_id FROM ci_streaks s JOIN projects p ON p.id = s.project_id
        WHERE s.project_id=$1 AND s.env=$2 AND s.closed_at IS NULL`,
      [p.projectId, p.env],
    );
    if (!open) return [];
    const live = await liveFixCards(tx, open.streak_id);
    const appends = [
      {
        streamId: streamId.project(p.projectId),
        event: {
          type: 'CiStreakClosed' as const,
          payload: { streakId: open.streak_id, orgId: open.org_id, projectId: p.projectId, reason: p.reason },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(open.org_id, p.projectId),
      },
    ];
    const comments =
      p.reason === 'passed' && p.passText
        ? await Promise.all(
            live.map(async (c) => {
              const card = await one(tx, 'SELECT id, org_id, project_id FROM cards WHERE id=$1', [c.id]);
              return card
                ? cardMessage(card, { kind: 'system' }, 'system', p.passText as string, {
                    ciStreakId: open.streak_id,
                  })
                : null;
            }),
          )
        : [];
    await ctx.store.append([...appends, ...comments.filter((c) => c !== null)], { tx });
    return live;
  });
  return cards.map((c) => c.ref);
}

/** The open desk item id of a subject (to keep the streak's link current). */
export async function openDeskItemId(db: Queryable, subjectKey: string): Promise<string | null> {
  const r = await one(db, `SELECT id FROM desk_items WHERE subject_key=$1 AND status='open'`, [
    subjectKey,
  ]).catch(() => undefined);
  return r?.id ?? null;
}
