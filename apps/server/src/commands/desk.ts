import { randomUUID } from 'node:crypto';
import {
  type AnswerDeskItemRequest,
  BATCH_QUESTION_SUBKIND,
  CEO_PERMISSION_SUBKIND,
  DESK_SUBKIND,
  type DeskActor,
  type DeskResolution,
  GATE_DESK_SUBKIND,
  HR_DESK_SUBKIND,
  isOrgManager,
  isPhaseDeskSubkind,
  type MarkDeskItemsReadResponse,
  type OutsideMark,
  type OwnerWordMark,
  type WatchAnswerMark,
  PLATFORM_APPROVAL_SUBKINDS,
  PR_TIMED_OUT_TWICE_SUBKIND,
  RECOMMENDABLE_CHOICES,
  type ResolveDeskItemRequest,
  type RestoreDeskItemsResponse,
  type ShipReleaseApproval,
  SIZE_EXCEPTION_SUBKIND,
  streamId,
  TOPICS_DESK_SUBKIND,
  UNMAPPED_TICKET_SUBKIND,
  WORKING_BRANCH_SUBKIND,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { projectRole } from '../authz/scope.ts';
import { acceptRecommendation, rejectRecommendation } from '../ceo/accept.ts';
import { applyOwnersAnswer, backlogTriageAnswered } from '../ceo/backlog-triage.ts';
import { onOwnerAnswer, onOwnerDecided } from '../ceo/learning.ts';
import { rememberFromDeskAnswer } from '../ceo/memory.ts';
import { resolveCeoPermissionItem } from '../ceo/permissions.ts';
import { mayReviewTopics, reviewAllProposed } from '../ceo/topics.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { deskDecisionOf } from '../desk/choices.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { resolveGateItemIn } from '../governance/gates.ts';
import { resolvePlatformApprovalIn } from '../platform-team/approvals.ts';
import { canAnswerItem, DESK_VISIBLE, deskScopeSql, dismissOnlyCloses } from '../queries/desk.ts';
import { DESK_WAITING_SQL } from '../queries/desk-attention.ts';
import { resolveShipReleaseIn } from '../release/approve.ts';
import { dismissReleaseShipIn, retryReleaseShipIn, startReleaseShipIn } from '../release/ship.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import {
  afterPlaybookRunDecision,
  PLAYBOOK_WORKSTATION_SUBKIND,
  resolvePlaybookRunIn,
} from '../sessions/playbooks.ts';
import { cardEscalationAnswered } from './card-escalation.ts';
import { cancelCardIn } from './cards.ts';
import { cardMessage, orgScope, projectScope, userActor } from './common.ts';
import { plannedVaultPath } from './decisions.ts';
import { dependencyCancelledAnswered, requestBranchRebuild } from './dependency-decisions.ts';
import { needsSplitQuestionAnswered } from './design-size.ts';
import { resolveDefinitionIn } from './designer.ts';
import {
  assertBoundVersion,
  type PasskeyProof,
  passkeyApprovedEvents,
  requiresPasskey,
} from './desk-passkey.ts';
import { resolveDevOpsApprovalIn } from './devops.ts';
import { environmentQuestionAnswered } from './env-questions.ts';
import { mergedAnswerNotes } from './escalation.ts';
import { resolveLargeMergeIn, resolveRequirementGapIn } from './finalize.ts';
import { runHygieneForConfirmedRepo, workingBranchAnsweredEvents } from './hygiene.ts';
import { continueIntake, mappingAnsweredEvents } from './intake.ts';
import { batchAnsweredEvents, batchDismissedEvents } from './intake-batch.ts';
import { editLedgerEntry } from './ledger.ts';
import { findNearDuplicate } from './ledger-checks.ts';
import { advanceLanes, laneResumedEvents, MERGE_CHECK_PAUSED_SUBKIND } from './merge-check-queue.ts';
import { needsSplitAnswered } from './needs-split.ts';
import { resolveOutboundIn } from './outbox.ts';
import { relayAuthoredBundles } from './pack-authoring.ts';
import { afterAssignmentDecision, PACK_ASSIGNMENT_SUBKIND, resolvePackAssignmentIn } from './pack-holders.ts';
import { resolvePhaseDeskItemIn } from './phases.ts';
import { resolveTimedOutTwice } from './pr-size-check.ts';
import { resolveRepoCreateIn, retryRepoCreateIn } from './repo-create.ts';
import { resolveSizeExceptionIn } from './size-exception.ts';
import { testerLoopAnswered } from './tester-loop.ts';
import { resolveVaultConflictIn } from './vaults.ts';
import { environmentRequestEvents } from './workstation-setup.ts';

const itemScope = (item: Row) =>
  item.project_id ? projectScope(item.org_id, item.project_id) : orgScope(item.org_id);

/** Locks a visible desk item (404 when not visible) with the columns authorization needs. */
async function lockItem(
  tx: Tx,
  user: AuthSession['user'],
  id: string,
): Promise<{ item: Row; mayAct: boolean }> {
  const item = await one(
    tx,
    `SELECT d.*, c.owner_user_id AS card_owner, c.decision_policy AS card_policy, c.status AS card_status
       FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id
      WHERE d.id = $2 AND ${DESK_VISIBLE} FOR UPDATE OF d`,
    [user.id, id],
  );
  if (!item) throw notFound('desk item not found');
  const role = item.project_id ? await projectRole(tx, user.id, item.project_id) : null;
  return { item, mayAct: canAnswerItem(item, user.id, role, await orgRoleOf(tx, user.id, item.org_id)) };
}

/** The option id is an `answer` choice of the item's decision (the registry's choices for its kind). */
function isAnswerChoice(item: Row, optionId: string): boolean {
  const decision = deskDecisionOf(item);
  return !!decision?.choices.some(
    (ch) => ch.id === optionId && ch.effect.via === 'answer' && ch.effect.optionId === optionId,
  );
}

const truncate = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * Answers a question: one append with `QuestionAnswered` + `LedgerEntryAdded` (+ the answer on the card thread).
 * Every card blocked only by this item goes back to the queue (docs/ARCHITECTURE.md section 15). The decision
 * file for the vault is M3's hook on `QuestionAnswered`.
 */
export async function answerDeskItem(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  req: AnswerDeskItemRequest,
  hooks: DeskTxHooks = {},
): Promise<{ ledgerEntryId: string; unblockedCardIds: string[] }> {
  const after: {
    mapped?: { intake: Row; projectKey: string };
    hygieneRepo?: string;
    batchQueued?: boolean;
    item?: Row;
    backlogTriage?: Awaited<ReturnType<typeof backlogTriageAnswered>>;
    laneResumed?: boolean;
  } = {};
  const answered = await withAppendTx(ctx.pool, async (tx) => {
    const { item, mayAct } = await lockItem(tx, user, id);
    if (item.subkind === DESK_SUBKIND.workstationHold)
      throw conflict(
        'decided_on_workstation',
        'This request is decided on the workstation, not answered here.',
      );
    if (item.status !== 'open') throw conflict('already_answered', `this item is already ${item.status}`);
    if (item.kind !== 'question' && item.kind !== 'escalation')
      throw badRequest('wrong_kind', 'approvals and alerts are resolved, not answered');
    // Manual QA is decided with the card's own actions (pass, skip, send back), which also close this item.
    if (item.subkind === 'manual_qa')
      throw badRequest(
        'use_qa_actions',
        'manual QA is decided on the card: pass, skip, send back or hand over (POST /api/cards/:id/qa/...)',
      );
    if (item.subkind === 'approval_step')
      throw badRequest(
        'use_approval_actions',
        'an approval is decided on the card: approve or send back (POST /api/cards/:id/approval/...)',
      );
    if (!mayAct) throw forbidden('only the card owner (or any manager, per the decision policy) can answer');
    // An outside answer (a public API key) is always a plain decision: no standing order, nothing remembered.
    if (hooks.outside && (req.ledger.scope !== 'decision' || req.remember))
      throw badRequest('validation_error', 'an API key answer is recorded as a decision only');
    // An option id is one of the item's stored options, or an answer choice of the item's registry entry (so items
    // that waited with no options, such as a parked loop, answer through their choices).
    if (
      req.optionId &&
      !(item.options as Array<{ id: string }>).some((o) => o.id === req.optionId) &&
      !isAnswerChoice(item, req.optionId)
    )
      throw badRequest('unknown_option', 'optionId is not one of the item options');

    const entryId = randomUUID();
    const scope = req.ledger.scope;
    const orgWide = scope === 'standing_order' && req.ledger.orgWide === true;
    // A project that keeps its decisions to itself (the platform project) never promotes an answer to the organization.
    if (orgWide && item.project_id) {
      const flag = await one(tx, 'SELECT decisions_project_only FROM projects WHERE id=$1', [
        item.project_id,
      ]);
      if (flag?.decisions_project_only)
        throw conflict(
          'project_only',
          'this project keeps its decisions at project level: they cannot be made organization-wide',
        );
    }
    // Standing orders bind agents beyond this card: project-wide ones need the project owner, org-wide ones the
    // org owner (the item's org is the project owner's org; other managers are only guests in it).
    if (scope === 'standing_order') {
      if (orgWide && !isOrgManager({ orgRole: await orgRoleOf(tx, user.id, item.org_id) }))
        throw forbidden('only the organization Owner and Admins can add organization-wide standing orders');
      if (!orgWide && item.project_id && (await projectRole(tx, user.id, item.project_id)) !== 'owner')
        throw forbidden('only the project owner can add project standing orders');
    }
    const title = req.ledger.title ?? truncate(item.title, 120);
    const body = `Question: ${item.title.trim()}\n\nAnswer: ${req.answer.trim()}`;

    const blocked = await rows<{ card_id: string }>(
      tx,
      `SELECT b.card_id FROM card_blockers b JOIN cards c ON c.id = b.card_id
        WHERE b.desk_item_id = $1 AND c.status = 'blocked'
          AND NOT EXISTS (SELECT 1 FROM card_blockers o WHERE o.card_id = b.card_id AND o.desk_item_id <> $1)`,
      [item.id],
    );
    const projectId = orgWide || !item.project_id ? undefined : (item.project_id as string);
    const vaultPath = await plannedVaultPath(tx, {
      scope,
      orgId: item.org_id,
      projectId,
      decision: {
        deskItemId: item.id,
        question: item.body?.trim() ? item.body : item.title,
        answeredAt: ctx.clock.now(),
      },
    });
    const by: DeskActor = { kind: 'user', userId: user.id };
    const events: AppendInput[] = [
      {
        streamId: streamId.desk(item.id),
        event: {
          type: 'QuestionAnswered',
          payload: {
            deskItemId: item.id,
            answer: req.answer,
            ...(req.optionId ? { answerOption: req.optionId } : {}),
            answeredBy: by,
            ledgerEntryId: entryId,
            unblockedCardIds: req.keepBlockedUntil ? [] : blocked.map((b) => b.card_id),
            ...(req.keepBlockedUntil ? { keepBlockedUntil: req.keepBlockedUntil } : {}),
            ...(hooks.ownerWord ? { ownerWord: hooks.ownerWord } : {}),
            ...(hooks.watch ? { watch: hooks.watch } : {}),
          },
        },
        actor: userActor(user.id),
        scope: itemScope(item),
      },
      {
        streamId: streamId.ledger(entryId),
        event: {
          type: 'LedgerEntryAdded',
          payload: {
            entryId,
            scope,
            ...(orgWide || !item.project_id ? {} : { projectId: item.project_id }),
            ...(scope !== 'standing_order' && item.card_id ? { cardId: item.card_id } : {}),
            title,
            body,
            tags: [],
            sourceDeskItemId: item.id,
            ...(vaultPath ? { vaultPath } : {}),
            ...(hooks.outside ? { outside: hooks.outside } : {}),
          },
        },
        actor: userActor(user.id),
        scope: scope === 'standing_order' && orgWide ? orgScope(item.org_id) : itemScope(item),
      },
    ];
    if (item.card_id) {
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [item.card_id]);
      if (card)
        events.push(
          cardMessage(card, { kind: 'user', userId: user.id }, 'answer', req.answer, {
            deskItemId: item.id,
            ...(hooks.outside ? { outside: hooks.outside } : {}),
          }),
        );
    }
    events.push(
      ...(await mergedAnswerNotes(
        tx,
        item,
        blocked.map((b) => b.card_id),
        { kind: 'user', userId: user.id },
        req.answer,
        hooks.outside ? { outside: hooks.outside } : {},
      )),
    );
    // M7: the answer to a mapping question maps the intake's ticket to the chosen project (the option id).
    if (item.subkind === UNMAPPED_TICKET_SUBKIND) {
      if (!req.optionId) throw badRequest('option_required', 'pick the project this ticket belongs to');
      const m = await mappingAnsweredEvents(tx, item, user, req.optionId);
      if (m) {
        events.push(...m.events);
        after.mapped = { intake: m.intake, projectKey: m.projectKey };
      }
    }
    // Batch intake (#63): the answer goes to the ticket the question was about (the desk item's data names the
    // batch item); the item gets a new BA task that carries it.
    if (item.subkind === BATCH_QUESTION_SUBKIND) {
      const b = await batchAnsweredEvents(tx, item, req.answer);
      events.push(...b.events);
      after.batchQueued = b.queued;
    }
    // Hygiene: the answer to a working-branch question stores the branch on the repository.
    if (item.subkind === WORKING_BRANCH_SUBKIND) {
      const b = await workingBranchAnsweredEvents(tx, item, user, req);
      events.push(...b.events);
      if (b.hygieneForRepo) after.hygieneRepo = b.hygieneForRepo;
    }
    // A paused merge check ("It is fixed: test again"): the lane goes on; the waiting cards are tested after the commit.
    if (item.subkind === MERGE_CHECK_PAUSED_SUBKIND) {
      const resumed = await laneResumedEvents(tx, item);
      events.push(...resumed);
      after.laneResumed = resumed.length > 0;
    }
    await ctx.store.append(events, { tx });
    // The tester loop: each option of that question performs its action (bug card, back to the tester, cancel).
    await testerLoopAnswered(ctx, tx, item, req.optionId, req.answer, {
      user,
      actor: userActor(user.id),
      author: { kind: 'user', userId: user.id },
    });
    // A cancelled dependency: drop it, rebuild the card without its code, wait for a replacement, or cancel the card.
    await dependencyCancelledAnswered(
      ctx,
      tx,
      item,
      req.optionId,
      req.answer,
      {
        user,
        actor: userActor(user.id),
        author: { kind: 'user', userId: user.id },
        by: { kind: 'user', userId: user.id },
      },
      {
        cancel: async (b, reason) => {
          await cancelCardIn(ctx, tx, user, b, reason);
        },
        rebuild: (b, decision) => requestBranchRebuild(ctx, tx, b, decision, userActor(user.id)),
      },
    );
    // A card escalation (parked loop, repeated question, conflict, stop-loss): to the BA or cancel the card.
    await cardEscalationAnswered(ctx, tx, item, req.optionId, req.answer, {
      user,
      actor: userActor(user.id),
      author: { kind: 'user', userId: user.id },
    });
    // Needs split: the owner keeps the over-budget card, sends it to the BA anyway or cancels it.
    await needsSplitAnswered(ctx, tx, item, req.optionId, req.answer, {
      user,
      actor: userActor(user.id),
      name: user.displayName,
    });
    // The architect's needs-split question: split sends the card back to the BA, build completes the design.
    await needsSplitQuestionAnswered(ctx, tx, item, req.optionId, req.answer, {
      user,
      actor: userActor(user.id),
      name: user.displayName,
    });
    const triageAnswer = await backlogTriageAnswered(ctx, tx, item, req.optionId, user);
    if (triageAnswer) after.backlogTriage = triageAnswer;
    // An environment problem: "Let DevOps fix it" files the one request; any other answer withdraws the open ones.
    await environmentQuestionAnswered(
      ctx,
      tx,
      item,
      req.optionId,
      req.answer,
      { user, actor: userActor(user.id) },
      req.keepBlockedUntil ? [] : blocked.map((b) => b.card_id),
    );
    after.item = item;
    if (hooks.withinTx) await hooks.withinTx(tx);
    return { ledgerEntryId: entryId, unblockedCardIds: blocked.map((b) => b.card_id) };
  });
  if (after.backlogTriage) await applyOwnersAnswer(ctx, user, after.backlogTriage);
  if (after.mapped) continueIntake(ctx, after.mapped.intake, after.mapped.projectKey);
  if (after.batchQueued) ctx.services.dispatcher.trigger();
  if (after.hygieneRepo) await runHygieneForConfirmedRepo(ctx, after.hygieneRepo);
  if (after.laneResumed)
    await advanceLanes(ctx).catch((err) => ctx.log.warn({ err }, 'merge-check lanes not advanced'));
  // The CEO learns from the owner's own answers (training observation, pattern candidates) and keeps a rule on request.
  const ans = after.item;
  if (ans && (await orgRoleOf(ctx.pool, user.id, ans.org_id)) === 'owner') {
    await onOwnerAnswer(ctx, ans.org_id, user.id, ans, { optionId: req.optionId, text: req.answer }).catch(
      (err) => ctx.log.error({ err }, 'ceo learning failed'),
    );
    if (req.remember)
      await rememberFromDeskAnswer(
        ctx,
        ans.org_id,
        user.id,
        { id: ans.id, title: ans.title, subkind: ans.subkind },
        req.answer,
      ).catch((err) => ctx.log.error({ err }, 'ceo remember failed'));
  }
  return answered;
}

/** Approves, rejects or acknowledges a non-question item. The domain event it triggers is the owning milestone's. */
export async function resolveDeskItem(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  req: ResolveDeskItemRequest,
  hooks: DeskTxHooks = {},
  proof?: PasskeyProof,
): Promise<void> {
  await closeItem(ctx, user, id, req.resolution, {
    proof,
    withinTx: hooks.withinTx,
    outside: hooks.outside,
    ownerWord: hooks.ownerWord,
    ownerWordBoundSha: hooks.ownerWordBoundSha,
    watch: hooks.watch,
    note: req.note,
    editedBody: req.editedBody,
    onDuplicate: req.onDuplicate,
    workstationId: req.workstationId,
    release: req.release,
    scope: req.scope,
    gapListKey: req.gapListKey,
  });
}

export async function dismissDeskItem(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  note?: string,
  hooks: DeskTxHooks = {},
): Promise<void> {
  await closeItem(ctx, user, id, 'dismissed', {
    note,
    withinTx: hooks.withinTx,
    outside: hooks.outside,
    ownerWord: hooks.ownerWord,
  });
}

/** What a close leaves to do after its transaction commits. */
interface CloseAfter {
  mergeInto?: { id: string; body: string };
  workstationToDeliver?: string | undefined;
  cleanupWorkstations: string[];
  devops: boolean;
  devopsAlways: boolean;
  partial: boolean;
  phases: boolean;
  ceoItem?: Row;
  topicsItem?: Row;
  packWorkstation?: string | undefined;
  packAccepted: boolean;
  packId?: string | undefined;
  playbookRun?: { requestId: string; accepted: boolean } | undefined;
  /** A decision item Ada recommended on, decided by a person: the response is recorded after the commit. */
  decidedItem?: Row;
}

interface CloseOptions {
  note?: string | undefined;
  editedBody?: string | undefined;
  onDuplicate?: 'merge' | undefined;
  workstationId?: string | undefined;
  release?: ShipReleaseApproval | undefined;
  /** A DevOps switch item: `always` also turns the switch on; other kinds ignore it. */
  scope?: 'once' | 'always' | undefined;
  /** Dismissed as read (Dismiss on an FYI item, Mark all as read): the item may be restored. */
  read?: boolean | undefined;
  /** The verified passkey assertion that approves a merge or a release (GWP-259). */
  proof?: PasskeyProof | undefined;
  withinTx?: DeskTxHooks['withinTx'];
  /** Closed through a public API key: the closing event carries the mark. */
  outside?: DeskTxHooks['outside'];
  ownerWord?: DeskTxHooks['ownerWord'];
  ownerWordBoundSha?: DeskTxHooks['ownerWordBoundSha'];
  /** Decided by the owner from their watch: the closing event carries the mark (it never stands in for a passkey). */
  watch?: DeskTxHooks['watch'];
  /** Finish anyway on a requirement gap: the key of the missing list the person decided on. */
  gapListKey?: string | undefined;
}

/** A desk item the person may see, for the passkey challenge (the same visibility and rules as resolving it). */
export async function deskItemForPasskey(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
): Promise<{ item: Row; mayAct: boolean }> {
  return withAppendTx(ctx.pool, (tx) => lockItem(tx, user, id));
}

/** Work a caller runs inside the answer's own transaction, right before it commits; a throw rolls the answer back. */
export interface DeskTxHooks {
  withinTx?: ((tx: Tx) => Promise<void>) | undefined;
  /** Set when a public API key acts: the ledger entry, the thread answer and the closing event carry it as outside content. */
  outside?: OutsideMark | undefined;
  /** Decided on the owner's verified word, carried out by Ada (GWP-606): the closing event carries the mark. */
  ownerWord?: OwnerWordMark | undefined;
  /**
   * Owner's decision D1: a passkey-bound merge approved on the owner's word, bound to the commit Ada showed (the server
   * checked the target is the working branch). Stands in for the passkey on this path only.
   */
  ownerWordBoundSha?: string | undefined;
  /** Answered by the owner from their watch (a direct answer): the event carries the mark. Never relaxes a passkey check. */
  watch?: WatchAnswerMark | undefined;
}

async function closeItem(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  resolution: DeskResolution,
  opts: CloseOptions = {},
) {
  const after = await withAppendTx(ctx.pool, async (tx) => {
    const { item, mayAct } = await lockItem(tx, user, id);
    const out = await closeLockedItemIn(ctx, tx, user, item, mayAct, resolution, opts);
    if (opts.withinTx) await opts.withinTx(tx);
    return out;
  });
  await afterClose(ctx, user, resolution, opts, after);
}

/**
 * Closes a locked item inside the caller's transaction: the per-kind effect of the resolution and one `DeskItemResolved`.
 * Returns the work to run after the commit (afterClose). A new branch here that gives `dismissed` an effect must be added
 * to dismissOnlyCloses (queries/desk.ts), or Mark all as read would run it.
 */
async function closeLockedItemIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  item: Row,
  mayAct: boolean,
  resolution: DeskResolution,
  opts: CloseOptions,
): Promise<CloseAfter> {
  const { note, editedBody, onDuplicate, workstationId, release, scope } = opts;
  const after: CloseAfter = {
    cleanupWorkstations: [],
    devops: false,
    devopsAlways: false,
    partial: false,
    phases: false,
    packAccepted: false,
  };
  if (
    item.status === 'open' &&
    item.ceo_recommendation &&
    RECOMMENDABLE_CHOICES[item.subkind ?? ''] &&
    (resolution === 'approved' || resolution === 'rejected')
  )
    after.decidedItem = item;
  // A24: a hold is decided on the workstation (or with a passkey) and closes when the runner stops reporting it.
  if (item.subkind === DESK_SUBKIND.workstationHold)
    throw conflict(
      'decided_on_workstation',
      'This request is decided on the workstation: refuse it here, approve it with a passkey, or open the approvals page.',
    );
  // Acknowledging a "repository not created" alert is not giving up on the request: Retry still works on it while
  // the request is failed (retryRepoCreateIn enforces that), and the alert is not resolved a second time.
  const retryClosedAlert =
    item.status !== 'open' &&
    item.kind === 'alert' &&
    (item.subkind === 'repo_create_failed' || item.subkind === 'release_failed') &&
    resolution === 'approved';
  if (item.status !== 'open' && !retryClosedAlert)
    throw conflict('already_resolved', `this item is already ${item.status}`);
  if (item.kind === 'question' && resolution !== 'dismissed')
    throw badRequest('wrong_kind', 'questions are answered (POST /api/desk/:id/answer) or dismissed');
  if (!mayAct) throw forbidden('only the card owner (or any manager, per the decision policy) can do this');
  // A merge or a release that needs a passkey: approved only with the proof, and only at the version it was signed for
  // (checked here, under the item's lock, so a push cannot slip in between). An approval step is decided on its card.
  // The owner's word (D1) stands in only for a large merge, bound to the commit Ada showed (expectedSha below).
  const ownerWordBound =
    !!opts.ownerWord &&
    !!opts.ownerWordBoundSha &&
    item.subkind === 'large_merge' &&
    resolution === 'approved';
  const passkeyApproval =
    item.subkind !== 'approval_step' && !ownerWordBound && requiresPasskey(item, resolution);
  if (passkeyApproval) await assertBoundVersion(tx, item, opts.proof, release);
  // The commit Ada showed must still be the card's head, checked under the card's lock as the passkey's version is.
  if (ownerWordBound) {
    const head = await one(tx, 'SELECT head_sha FROM cards WHERE id=$1 FOR UPDATE', [item.card_id]);
    if (!head?.head_sha || head.head_sha !== opts.ownerWordBoundSha)
      throw conflict('stale', 'the code changed after it was shown: show it again');
  }
  // The CEO's recommendations are the Owner's to accept (docs/design/ceo-agent-v2.md: Admins read only).
  if (item.subkind === 'ceo_recommendation') {
    if ((await orgRoleOf(tx, user.id, item.org_id)) !== 'owner')
      throw forbidden('only the organization Owner can accept or decline the CEO recommendations');
    after.ceoItem = item;
  }
  // The batch of research topics: only who may review them answers (in a customer organization, the Owner alone).
  if (item.subkind === TOPICS_DESK_SUBKIND) {
    if (!(await mayReviewTopics(tx, user.id, item.org_id)))
      throw forbidden('only the organization Owner can decide what is sent to Guildwise');
    after.topicsItem = item;
  }
  // p3 card 11: a step waiting on a workstation is a notice. Closing it (Dismiss or any other resolution) only resolves the
  // item: no runner command, no DevOps resolve, so the local hold keeps its state and only the local CLI decides it ("the
  // server can ask, never choose").
  if (item.subkind === DESK_SUBKIND.workstationLocalStep) {
    // notice-only: nothing else happens in this transaction
  } else if (item.kind === 'tool') {
    // The server decides nothing about what may be installed: it relays the answer, the runner checks it again.
    const d = (item.data ?? {}) as { workstationId?: string; requestId?: string; needsPasskey?: boolean };
    if (resolution === 'approved' && d.needsPasskey)
      throw conflict('needs_passkey', 'This tool needs your passkey; approve it with the passkey sheet.');
    if (d.workstationId && d.requestId && (resolution === 'approved' || resolution === 'rejected')) {
      await enqueueRunnerCommand(
        tx,
        d.workstationId,
        resolution === 'approved' ? 'tool.install' : 'tool.decline',
        { requestId: d.requestId },
      );
      after.workstationToDeliver = d.workstationId;
      // the environment check runs again, so the project goes on with the tool in place
      if (resolution === 'approved' && item.project_id) {
        const events = await environmentRequestEvents(
          ctx,
          tx,
          item.project_id,
          d.workstationId,
          'tool_approved',
        );
        if (events.length) await ctx.store.append(events, { tx });
      }
    }
  } else if (item.kind === 'approval' && item.subkind === 'devops') {
    // M3 kinds: resolving the item acts on the DevOps request / paused vault in the same transaction.
    if (resolution === 'acknowledged')
      throw badRequest('wrong_resolution', 'a DevOps approval is approved or rejected');
    // a shared switch item answers its primary request (data.requestId); others wait on it
    const req = await one(
      tx,
      `SELECT id FROM devops_requests WHERE approval->>'deskItemId' = $1
        ORDER BY (id::text = $2) DESC, created_at LIMIT 1`,
      [item.id, String((item.data as { requestId?: string } | null)?.requestId ?? '')],
    );
    if (!req) throw notFound('devops request not found');
    const r = await resolveDevOpsApprovalIn(
      ctx,
      tx,
      user,
      req.id,
      resolution === 'approved' ? 'approved' : 'rejected',
      note,
      scope,
    );
    after.devops = true;
    after.devopsAlways = r.always;
    // G-Q8: one of the two parties said yes; the item stays open for the other.
    after.partial = !r.final;
  } else if (item.kind === 'approval' && item.subkind === CEO_PERMISSION_SUBKIND) {
    // "Authorize this execution": approved = once, rejected = deny; the waiting turn reads the answer on its next poll.
    if (resolution === 'acknowledged')
      throw badRequest('wrong_resolution', 'an execution is authorized or denied');
    await resolveCeoPermissionItem(ctx, tx, user, item, resolution);
  } else if (item.kind === 'approval' && item.subkind === 'large_merge' && resolution !== 'dismissed') {
    if (resolution === 'acknowledged')
      throw badRequest('wrong_resolution', 'a merge approval is approved or rejected');
    after.workstationToDeliver =
      (await resolveLargeMergeIn(ctx, tx, user, item, resolution, note, {
        expectedSha: ownerWordBound
          ? opts.ownerWordBoundSha
          : passkeyApproval && typeof opts.proof?.versionInput.headSha === 'string'
            ? opts.proof.versionInput.headSha
            : undefined,
      })) ?? undefined;
  } else if (item.kind === 'approval' && item.subkind === DESK_SUBKIND.requirementGap) {
    // The owner decides: Finish anyway (approved) or Keep it open (rejected). Never dismissed, so the card is not left waiting.
    if (resolution === 'dismissed' || resolution === 'acknowledged')
      throw badRequest('wrong_resolution', 'decide it: Finish anyway or Keep it open');
    after.workstationToDeliver =
      (await resolveRequirementGapIn(ctx, tx, user, item, resolution, note, opts.gapListKey ?? null)) ??
      undefined;
  } else if (item.kind === 'approval' && item.subkind === SIZE_EXCEPTION_SUBKIND) {
    // A size exception: approved keeps the over-budget pull request as one, rejected sends it back to its author.
    await resolveSizeExceptionIn(ctx, tx, user, item, resolution, note);
  } else if (item.kind === 'approval' && PLATFORM_APPROVAL_SUBKINDS.has(item.subkind)) {
    // Platform team (Lean Team v3): deploy and downtime approvals and stop-loss decisions on the platform organisation's
    // desk, a grant request on the client organisation's desk.
    await resolvePlatformApprovalIn(ctx, tx, user, item, resolution, note);
  } else if (isPhaseDeskSubkind(item.subkind)) {
    // Phases: confirm a BA proposal, approve or reject the follow-ups, acknowledge the results (any member).
    await resolvePhaseDeskItemIn(ctx, tx, user, item, resolution, note);
    after.phases = true;
  } else if (item.kind === 'approval' && item.subkind === GATE_DESK_SUBKIND) {
    // S-B1: an agent paused on a gated action; approved lets its next attempt go through (once)
    await resolveGateItemIn(ctx, tx, user, item, resolution);
  } else if (item.kind === 'approval' && item.subkind === PACK_ASSIGNMENT_SUBKIND) {
    // R3a: the member decides whether a pack may be placed on their workstation; approved lets the runner clone it.
    if (resolution === 'acknowledged')
      throw badRequest('wrong_resolution', 'a pack is allowed on your workstation or declined');
    after.packWorkstation = await resolvePackAssignmentIn(ctx, tx, user, item, resolution);
    after.packAccepted = resolution === 'approved';
    after.packId = (item.data as { packId?: string } | null)?.packId;
  } else if (item.kind === 'approval' && item.subkind === PLAYBOOK_WORKSTATION_SUBKIND) {
    // Q69: the chat person picks one of their workstations for an agent-started playbook, or declines
    after.playbookRun = await resolvePlaybookRunIn(ctx, tx, user, item, resolution as never, workstationId);
  } else if (item.kind === 'approval' && item.subkind === 'definition') {
    // M10: approving makes the role or workflow available; only the owner decides.
    await resolveDefinitionIn(ctx, tx, user, item, resolution, note);
  } else if (item.kind === 'approval' && item.subkind === 'outbound') {
    // M8: only the card's owner decides; an approved draft is posted by their own workstation, exactly as approved.
    after.workstationToDeliver =
      (await resolveOutboundIn(ctx, tx, user, item, resolution, note, editedBody)) ?? undefined;
  } else if (item.kind === 'approval' && item.subkind === 'ship_release') {
    // Ship release: only the project owner decides; approving records the version, components and notes (nothing is pushed).
    await resolveShipReleaseIn(ctx, tx, user, item, resolution, release);
    // Approved: the release commit goes to a workstation in the same transaction (none available: the approval rolls back).
    if (resolution === 'approved') after.workstationToDeliver = await startReleaseShipIn(ctx, tx, user, item);
  } else if (item.kind === 'approval' && item.subkind === 'repo_create') {
    // Approved repository setup: only the project owner decides; their own workstation creates it with their gh login.
    after.workstationToDeliver =
      (await resolveRepoCreateIn(ctx, tx, user, item, resolution, note)) ?? undefined;
  } else if (item.kind === 'alert' && item.subkind === 'release_failed') {
    // A stopped release: Retry sends the stored command again; Dismiss abandons the release.
    if (resolution === 'approved') after.workstationToDeliver = await retryReleaseShipIn(ctx, tx, user, item);
    else if (resolution === 'dismissed')
      after.cleanupWorkstations = await dismissReleaseShipIn(ctx, tx, user, item);
  } else if (item.kind === 'alert' && item.subkind === 'repo_create_failed' && resolution === 'approved') {
    // Retry of a failed repository creation (works for alerts stored without options, too): owner only, and the
    // request must still be failed; the same request goes to the owner's workstation again.
    after.workstationToDeliver = await retryRepoCreateIn(ctx, tx, user, item);
  } else if (
    item.kind === 'escalation' &&
    item.subkind === MERGE_CHECK_PAUSED_SUBKIND &&
    (resolution === 'approved' || resolution === 'acknowledged')
  ) {
    // "It is fixed: test again": the lane goes on; the waiting cards are tested (advanceLanes below)
    await ctx.store.append(await laneResumedEvents(tx, item), { tx });
  } else if (item.kind === 'escalation' && item.subkind === 'vault_conflict' && resolution !== 'dismissed') {
    if (resolution !== 'acknowledged')
      throw badRequest('wrong_resolution', 'a vault conflict is acknowledged once you have resolved it');
    const wv = await one(
      tx,
      'SELECT workstation_id, vault_id FROM workstation_vaults WHERE desk_item_id = $1',
      [item.id],
    );
    if (!wv) throw notFound('vault conflict not found');
    await resolveVaultConflictIn(ctx, tx, user, wv.vault_id, wv.workstation_id);
    after.workstationToDeliver = wv.workstation_id;
  }
  // An approved standing-order proposal (HR, the CEO, a card's answer) becomes a ledger entry in the same transaction as
  // the approval: a near-duplicate of a live order refuses the approval (409, the item stays open) unless the owner asks
  // to merge it into that order, so "Approved" always means "it is in the ledger".
  const orderEvents: AppendInput[] = [];
  if (
    item.kind === 'approval' &&
    item.subkind === HR_DESK_SUBKIND.standingOrder &&
    resolution === 'approved'
  ) {
    const body = (editedBody?.trim() || item.body || '').trim();
    const projectId: string | undefined = item.project_id ?? undefined;
    const title =
      String(item.title)
        .replace(/^Add a standing order: /, '')
        .slice(0, 120) || 'Standing order';
    const live = await rows<{ id: string; title: string; body: string }>(
      tx,
      `SELECT id, title, body FROM ledger_entries
        WHERE org_id=$1 AND scope='standing_order' AND superseded_by IS NULL AND retired_at IS NULL
          AND (project_id IS NULL OR project_id IS NOT DISTINCT FROM $2::uuid)
        ORDER BY created_at DESC, id`,
      [item.org_id, projectId ?? null],
    );
    const dup = findNearDuplicate({ title, body }, live);
    if (dup && onDuplicate !== 'merge')
      throw conflict(
        'duplicate_order',
        `a standing order that says the same already exists: "${dup.title}" (${dup.id}); merge this wording into it, or dismiss this proposal`,
        { existingId: dup.id, existingTitle: dup.title },
      );
    if (dup) after.mergeInto = { id: dup.id, body };
    else {
      const entryId = randomUUID();
      const vaultPath = await plannedVaultPath(tx, {
        scope: 'standing_order',
        orgId: item.org_id,
        projectId,
      });
      orderEvents.push({
        streamId: streamId.ledger(entryId),
        event: {
          type: 'LedgerEntryAdded',
          payload: {
            entryId,
            scope: 'standing_order',
            ...(projectId ? { projectId } : {}),
            title,
            body,
            tags: ['hr'],
            sourceDeskItemId: item.id,
            ...(vaultPath ? { vaultPath } : {}),
          },
        },
        actor: userActor(user.id),
        scope: itemScope(item),
      });
    }
  }
  const batchEvents =
    item.subkind === BATCH_QUESTION_SUBKIND && resolution === 'dismissed'
      ? await batchDismissedEvents(tx, item)
      : [];
  // The owner decided about a "timed out twice" pull request (re-run it elsewhere, or leave it): the reminder stops.
  if (item.subkind === PR_TIMED_OUT_TWICE_SUBKIND && !retryClosedAlert && !after.partial) {
    const prReviewId = (item.data as { prReviewId?: string } | null)?.prReviewId;
    if (prReviewId)
      await resolveTimedOutTwice(ctx, tx, prReviewId, 'owner_acted', user.id, { skipAlertClose: true });
  }
  if (!retryClosedAlert && !after.partial)
    await ctx.store.append(
      [
        ...batchEvents,
        ...orderEvents,
        ...(passkeyApproval && opts.proof ? passkeyApprovedEvents(user.id, item, opts.proof) : []),
        {
          streamId: streamId.desk(item.id),
          event: {
            type: 'DeskItemResolved',
            payload: {
              deskItemId: item.id,
              resolution,
              ...(passkeyApproval && opts.proof
                ? {
                    passkey: {
                      versionHash: opts.proof.versionHash,
                      versionLabel: opts.proof.versionLabel,
                      passkeyId: opts.proof.passkeyId,
                      challengeId: opts.proof.challengeId,
                    },
                  }
                : {}),
              ...(note ? { note } : {}),
              ...(editedBody ? { editedBody } : {}),
              by: { kind: 'user', userId: user.id },
              ...(opts.read ? { read: true as const } : {}),
              ...(after.devopsAlways ? { scope: 'always' as const } : {}),
              ...(opts.outside ? { outside: opts.outside } : {}),
              ...(opts.ownerWord ? { ownerWord: opts.ownerWord } : {}),
              ...(opts.watch ? { watch: opts.watch } : {}),
            },
          },
          actor: userActor(user.id),
          scope: itemScope(item),
        },
      ],
      { tx },
    );
  return after;
}

async function afterClose(
  ctx: Ctx,
  user: AuthSession['user'],
  resolution: DeskResolution,
  opts: CloseOptions,
  after: CloseAfter,
): Promise<void> {
  const { mergeInto, workstationToDeliver, cleanupWorkstations, devops, phases, ceoItem, topicsItem } = after;
  const { packWorkstation, packAccepted, packId, playbookRun } = after;
  const { note } = opts;
  // Merge: the existing order takes the new wording (its permissions apply; the earlier wording stays in its history).
  if (mergeInto) await editLedgerEntry(ctx, user, mergeInto.id, { body: mergeInto.body });
  if (devops || phases) ctx.services.dispatcher.trigger();
  if (topicsItem && (resolution === 'approved' || resolution === 'rejected'))
    await reviewAllProposed(
      ctx,
      user.id,
      topicsItem.org_id,
      resolution === 'approved' ? 'accepted' : 'rejected',
    );
  if (ceoItem) {
    if (resolution === 'approved') await acceptRecommendation(ctx, user, ceoItem);
    else await rejectRecommendation(ctx, user, ceoItem, note);
  }
  if (after.decidedItem)
    await onOwnerDecided(
      ctx,
      after.decidedItem.org_id,
      user.id,
      after.decidedItem,
      resolution === 'approved' ? 'approved' : 'rejected',
    ).catch(() => undefined);
  if (workstationToDeliver) await ctx.services.gateway.deliverPending(workstationToDeliver);
  // a merge approved on the desk may have entered the merge-check queue
  void advanceLanes(ctx).catch((err) => ctx.log.warn({ err }, 'merge-check lanes not advanced'));
  // The kept release ref cleanup after a Dismiss: delivered without waiting, Dismiss never depends on the runner.
  for (const ws of cleanupWorkstations)
    void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
  if (playbookRun) await afterPlaybookRunDecision(ctx, playbookRun);
  if (packWorkstation) {
    await afterAssignmentDecision(ctx, packWorkstation);
    if (packAccepted && packId) await relayAuthoredBundles(ctx, packId);
  }
}

/**
 * Locks the requested items within the Desk list's scope (deskScopeSql), in id order, with their attention computed on the
 * locked row (DESK_WAITING_SQL, the one classification) and the columns authorization needs.
 */
async function lockScopedItems(
  tx: Tx,
  user: AuthSession['user'],
  orgId: string | null,
  ids: string[],
): Promise<Map<string, Row>> {
  const locked = await rows(
    tx,
    `SELECT d.*, c.owner_user_id AS card_owner, c.decision_policy AS card_policy, c.status AS card_status,
            ${DESK_WAITING_SQL} AS attention_waiting
       FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id
      WHERE d.id = ANY($4::uuid[]) AND ${deskScopeSql}
      ORDER BY d.id FOR UPDATE OF d`,
    [user.id, null, orgId, ids],
  );
  return new Map(locked.map((r) => [r.id as string, r]));
}

async function mayActOn(tx: Tx, user: AuthSession['user'], item: Row): Promise<boolean> {
  const role = item.project_id ? await projectRole(tx, user.id, item.project_id) : null;
  return canAnswerItem(item, user.id, role, await orgRoleOf(tx, user.id, item.org_id));
}

const uniqueIds = (ids: string[]) => [...new Set(ids)].sort();

/**
 * `POST /api/desk/mark-read`: Mark all as read (and the one-click Dismiss of an FYI item). One transaction; each item is
 * checked again on its locked row: an item Waiting on you when the request runs is never dismissed, whatever the client
 * sent, and neither is one whose Dismiss would decide something. Each dismissed item gets its own `DeskItemResolved`
 * (`read: true`) through the same close path as a single Dismiss. Idempotent.
 */
export async function markDeskItemsRead(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string | null,
  ids: string[],
): Promise<MarkDeskItemsReadResponse> {
  const res: MarkDeskItemsReadResponse = { dismissed: [], alreadyDismissed: [], skipped: [] };
  const afters = await withAppendTx(ctx.pool, async (tx) => {
    const locked = await lockScopedItems(tx, user, orgId, ids);
    const out: CloseAfter[] = [];
    for (const id of uniqueIds(ids)) {
      const item = locked.get(id);
      if (!item) res.skipped.push({ id, reason: 'not_found' });
      else if (item.status === 'dismissed' && item.read_dismissed_at) res.alreadyDismissed.push(id);
      else if (item.status !== 'open') res.skipped.push({ id, reason: 'not_open' });
      else if (item.attention_waiting === true) res.skipped.push({ id, reason: 'waiting' });
      else if (!dismissOnlyCloses(item)) res.skipped.push({ id, reason: 'needs_decision' });
      else if (!(await mayActOn(tx, user, item))) res.skipped.push({ id, reason: 'not_allowed' });
      else {
        out.push(await closeLockedItemIn(ctx, tx, user, item, true, 'dismissed', { read: true }));
        res.dismissed.push(id);
      }
    }
    return out;
  });
  for (const after of afters) await afterClose(ctx, user, 'dismissed', { read: true }, after);
  return res;
}

/**
 * `POST /api/desk/restore`: puts dismissed-as-read items back on the Desk (one `DeskItemRestored` each). The item keeps its
 * release record, so it comes back in the section its classification gives it; no card is blocked again. An item whose
 * subject already has a newer open item is left alone (`superseded`). Idempotent.
 */
export async function restoreDeskItems(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string | null,
  ids: string[],
): Promise<RestoreDeskItemsResponse> {
  const res: RestoreDeskItemsResponse = { restored: [], alreadyOpen: [], skipped: [] };
  await withAppendTx(ctx.pool, async (tx) => {
    const locked = await lockScopedItems(tx, user, orgId, ids);
    const events: AppendInput[] = [];
    for (const id of uniqueIds(ids)) {
      const item = locked.get(id);
      if (!item) res.skipped.push({ id, reason: 'not_found' });
      else if (item.status === 'open') res.alreadyOpen.push(id);
      else if (item.status !== 'dismissed' || !item.read_dismissed_at)
        res.skipped.push({ id, reason: 'not_restorable' });
      else if (!(await mayActOn(tx, user, item))) res.skipped.push({ id, reason: 'not_allowed' });
      else if (
        item.subject_key &&
        (await one(
          tx,
          `SELECT 1 FROM desk_items WHERE org_id=$1 AND subject_key=$2 AND status='open' AND id<>$3 LIMIT 1`,
          [item.org_id, item.subject_key, item.id],
        ))
      )
        res.skipped.push({ id, reason: 'superseded' });
      else {
        events.push({
          streamId: streamId.desk(item.id),
          event: {
            type: 'DeskItemRestored',
            payload: { deskItemId: item.id, by: { kind: 'user', userId: user.id } },
          },
          actor: userActor(user.id),
          scope: itemScope(item),
        });
        res.restored.push(id);
      }
    }
    if (events.length) await ctx.store.append(events, { tx });
  });
  return res;
}
