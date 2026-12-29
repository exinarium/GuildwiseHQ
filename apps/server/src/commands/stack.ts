import {
  type CardRestackPayload,
  CardRestackPayloadSchema,
  CardRestackResultSchema,
  streamId,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { passedReviewSql } from '../dispatcher/stack.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { identityFieldsFor } from './commit-as.ts';
import { cardMessage, projectScope, runnerActor, SYSTEM_ACTOR } from './common.ts';
import { rebaseConflictEvents } from './rebase.ts';

const BATCH = 20;
/** A `card.restack` with no answer after this long (the runner was offline) is asked again. */
const PENDING_TIMEOUT_MS = 30 * 60_000;

/**
 * Build ahead: where a card built on `base`'s branch must be moved. The base card's head once it has passed review
 * (`sha`), the working branch once it landed (`working`), or nowhere (null): it is back in Build or Review (the card
 * waits), or it was cancelled (the card is held: moving it onto the working branch would silently drop the base card's
 * code; Ada decides).
 */
export function restackTarget(base: {
  status: string;
  stage: string;
  head_sha: string | null;
  reviewed_sha: string | null;
  merged_into_working_at: unknown;
}): string | null {
  if (base.status === 'cancelled') return null;
  if (base.merged_into_working_at || base.status === 'done') return 'working';
  const passed =
    !!base.reviewed_sha &&
    base.reviewed_sha === base.head_sha &&
    ['owner_approval', 'test_deploy', 'test', 'docs', 'finalize'].includes(base.stage);
  return passed ? base.head_sha : null;
}

/**
 * Build ahead: stacked cards whose base card moved (a new reviewed head) or landed get a `card.restack` on their home
 * workstation (`CardRestackRequested`). Not while a shift of the card runs, while an update is out (unless it is older
 * than 30 minutes), during a back-off, or while the card's conflict build resolves that very target. Runs before the
 * order gate, which leaves stacked cards alone. Idempotent: each card is re-read under a row lock.
 */
export async function stackPass(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  const stale = new Date(now.getTime() - PENDING_TIMEOUT_MS);
  const due = await rows<{ id: string }>(
    ctx.pool,
    `SELECT c.id FROM cards c JOIN cards sb ON sb.id = c.stack_base_card_id
      WHERE c.claim_id IS NULL AND c.status NOT IN ('done','cancelled')
        AND c.home_workstation_id IS NOT NULL AND c.branch_name IS NOT NULL AND c.repo_id IS NOT NULL
        AND (c.retry_after IS NULL OR c.retry_after <= $1)
        AND (c.stack_restack_pending_at IS NULL OR c.stack_restack_pending_at < $2)
        AND sb.status <> 'cancelled'
        AND ((sb.status = 'done' OR sb.merged_into_working_at IS NOT NULL)
             OR (${passedReviewSql('sb')} AND sb.head_sha IS DISTINCT FROM c.stack_base_sha))
      ORDER BY c.number LIMIT ${BATCH}`,
    [now, stale],
  );
  let asked = 0;
  for (const { id } of due) {
    const done = await withAppendTx(ctx.pool, async (tx) => {
      const card = (
        await tx.query(
          `SELECT * FROM cards WHERE id=$1 AND claim_id IS NULL AND stack_base_card_id IS NOT NULL
             AND (stack_restack_pending_at IS NULL OR stack_restack_pending_at < $2) FOR UPDATE SKIP LOCKED`,
          [id, stale],
        )
      ).rows[0] as Row | undefined;
      if (!card) return false;
      const base = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [
        card.stack_base_card_id,
      ])) as Row | null;
      if (!base) return false;
      const target = restackTarget(base as Parameters<typeof restackTarget>[0]);
      if (!target || target === card.stack_base_sha) return false;
      // its conflict build merges this target; the update after its handoff records it
      if (card.stage === 'build' && card.stack_conflict_onto === target) return false;
      let payload: CardRestackPayload;
      try {
        payload = await restackPayload(tx, card, base, target);
      } catch (err) {
        ctx.log.warn({ cardId: card.id, err }, 'build ahead: no update could be asked for');
        return false;
      }
      await ctx.store.append(
        [
          {
            streamId: streamId.card(card.id),
            event: {
              type: 'CardRestackRequested',
              payload: {
                cardId: card.id,
                baseCardId: base.id,
                from: card.stack_base_sha,
                onto: target,
                reason: target === 'working' ? 'base_landed' : 'base_moved',
              },
            },
            actor: SYSTEM_ACTOR,
            scope: projectScope(card.org_id, card.project_id),
          },
        ],
        { tx },
      );
      await enqueueRunnerCommand(tx, card.home_workstation_id, 'card.restack', payload as never);
      return true;
    });
    if (done) asked++;
  }
  return asked;
}

export async function restackPayload(
  tx: Tx,
  card: Row,
  base: Row,
  target: string,
): Promise<CardRestackPayload> {
  const repo = (await one(tx, 'SELECT * FROM project_repos WHERE id=$1', [card.repo_id])) as Row;
  const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
  return CardRestackPayloadSchema.parse({
    cardId: card.id,
    ref: card.ref,
    projectKey: project.key,
    projectId: project.id,
    repoId: repo.id,
    remoteUrlNormalized: repo.remote_url_normalized,
    branchName: card.branch_name,
    workingBranch: card.base_branch ?? repo.working_branch ?? project.working_branch,
    from: card.stack_base_sha,
    onto:
      target === 'working'
        ? { kind: 'working' }
        : { kind: 'card', ref: base.ref, branch: base.branch_name, sha: target },
    ...(await identityFieldsFor(tx, project.id, card.home_workstation_id)),
  });
}

/** The thread note of an update that changed the card's code: what moved, and what runs again. */
export function restackRecheckText(
  ref: string,
  baseRef: string,
  landed: boolean,
  from: string,
  to: string,
): string {
  const what = landed
    ? `${baseRef} landed: ${ref} was moved onto the working branch`
    : `${baseRef} changed (${from.slice(0, 10)} -> ${to.slice(0, 10)}): ${ref} was updated onto it`;
  return `${what} and goes back to Build to run its checks, then review and test again.`;
}

/**
 * `command.result` of `card.restack`. An answer for an older request (the card's base or its target changed since) only
 * clears the pending update; the pass asks again. Moved with the same tree: the verdicts follow the new head and the card
 * goes on (onto the working branch: counted as a verification for the order re-check). Moved with a changed tree past
 * Build: back to Build for its checks, review and tests (a free build pass). A conflict: the existing conflict path, the
 * card waits in Build with all its commits and its builder merges the target. Busy: asked again; an error: back-off.
 */
export async function applyRestackResult(
  ctx: Ctx,
  workstationId: string,
  rawPayload: unknown,
  ok: boolean,
  rawResult: unknown,
  error?: string,
): Promise<void> {
  const parsed = CardRestackPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) return;
  const p = parsed.data;
  await withAppendTx(ctx.pool, async (tx) => {
    const card = (await tx.query('SELECT * FROM cards WHERE id=$1 FOR UPDATE', [p.cardId])).rows[0] as
      | Row
      | undefined;
    if (!card) return;
    const scope = projectScope(card.org_id, card.project_id);
    const failed = (reason: string, detail: string, backoff: boolean): AppendInput => ({
      streamId: streamId.card(card.id),
      event: {
        type: 'CardRestackFailed',
        payload: { cardId: card.id, reason, detail: detail.slice(0, 2000), backoff },
      },
      actor: runnerActor(workstationId),
      scope,
    });
    const base = card.stack_base_card_id
      ? ((await one(tx, 'SELECT * FROM cards WHERE id=$1', [card.stack_base_card_id])) as Row | null)
      : null;
    const expected = p.onto.kind === 'card' ? p.onto.sha : 'working';
    if (
      !base ||
      card.stack_base_sha !== p.from ||
      restackTarget(base as Parameters<typeof restackTarget>[0]) !== expected
    ) {
      if (card.stack_restack_pending_at)
        await ctx.store.append([failed('stale', 'the answer was for an older update', false)], { tx });
      return;
    }
    const r = CardRestackResultSchema.safeParse(rawResult);
    if (!ok || !r.success) {
      await ctx.store.append([failed('error', error ?? 'the Guildwise app gave no readable answer', true)], {
        tx,
      });
      return;
    }
    const res = r.data;
    if (!res.ok) {
      if ('busy' in res) {
        await ctx.store.append([failed('busy', 'a shift of the card was running', false)], { tx });
        return;
      }
      if ('conflict' in res) {
        const label = p.onto.kind === 'card' ? `${base.ref} ${base.branch_name}` : p.workingBranch;
        const events = rebaseConflictEvents(card, workstationId, card.stage, label, res.conflictedFiles);
        const first = events[0];
        if (first && first.event.type === 'RebaseConflict')
          first.event = {
            ...first.event,
            payload: { ...first.event.payload, stack: { baseCardId: base.id, onto: expected } },
          } as typeof first.event;
        const merge =
          p.onto.kind === 'card'
            ? `${base.ref}'s commit ${p.onto.sha} (its branch ${base.branch_name})`
            : `origin/${p.workingBranch} (${base.ref} landed)`;
        events.push(
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            `${card.ref} is built on ${base.ref}'s branch and could not be updated onto it automatically. Merge ${merge} into this branch, resolve the conflicts, run the checks and hand off. Nothing lands until then; no commit of ${card.ref} was lost. Do not commit on ${base.ref}'s branch.`,
          ),
        );
        await ctx.store.append(events, { tx });
        return;
      }
      await ctx.store.append([failed('error', res.error, true)], { tx });
      return;
    }
    const recheck = !res.treeSame && card.stage !== 'build';
    const requestedAt = card.stack_restack_pending_at
      ? new Date(card.stack_restack_pending_at).toISOString()
      : ctx.clock.now().toISOString();
    const onto =
      res.onto && res.onto.length >= 7 ? res.onto : p.onto.kind === 'card' ? p.onto.sha : res.headTo;
    const events: AppendInput[] = [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardRestacked',
          payload: {
            cardId: card.id,
            baseCardId: base.id,
            from: p.from,
            onto: p.onto.kind === 'card' ? { sha: onto } : { working: onto },
            headFrom: res.headFrom,
            headTo: res.headTo,
            treeSame: res.treeSame,
            recheck,
            fromStage: card.stage,
            requestedAt,
          },
        },
        actor: runnerActor(workstationId),
        scope,
      },
    ];
    if (!recheck && res.headTo !== res.headFrom) {
      // the head moved: with the same tree the verdicts follow it; with a changed tree at Build nothing is carried
      const carry = res.treeSame
        ? { kept: true, from: res.headFrom, paths: [], pathCount: 0 }
        : { kept: false, from: res.headFrom, codePaths: [], reason: 'updated onto its base card' };
      events.push({
        streamId: streamId.card(card.id),
        event: {
          type: 'CardHeadObserved',
          payload: {
            cardId: card.id,
            sha: res.headTo,
            source: 'rebase',
            from: res.headFrom,
            review: carry,
            test: carry,
            ownerApproval: carry,
          },
        },
        actor: runnerActor(workstationId),
        scope,
      });
    }
    if (recheck)
      events.push(
        cardMessage(
          card,
          { kind: 'system' },
          'system',
          restackRecheckText(card.ref, base.ref, p.onto.kind === 'working', p.from, onto),
        ),
      );
    await ctx.store.append(events, { tx });
  });
}
