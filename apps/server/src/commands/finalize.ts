import { createHash, randomUUID } from 'node:crypto';
import {
  type ChecklistItem,
  type CompletionAction,
  cardTicketRef,
  clientChangeTitle,
  DEFAULT_PR_BRANCH_PREFIX,
  DESK_SUBKIND,
  type FinalizeCardRequest,
  type FinalizeExecutePayload,
  type FinalizeResult,
  FinalizeResultSchema,
  GAP_LIST_CHANGED,
  GAP_LIST_UNCONFIRMED,
  GAP_REASON_LABEL,
  type GapReasonClass,
  gapReasonText,
  getStage,
  guardsInternalRef,
  isLeanTeamWorkflow,
  isNeverRan,
  isSafeGitRef,
  isSecurityItem,
  missingRequired,
  normaliseItemText,
  ownerApprovalSwitchesOf,
  pathListText,
  type RequirementChecklist,
  RequirementChecklistSchema,
  replaceInternalRef,
  requirementGapTitle,
  type StoredCompletionAction,
  streamId,
  ticketBranchPart,
  workReference,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { loadWorkflowById } from '../catalogue/loader.ts';
import { involvementLevelOf, involvementSwitch } from '../ceo/involvement.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { dependencyRefs, orderGate } from '../dispatcher/dependencies.ts';
import { conflict } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { ceoName, DEFAULT_CEO_NAME } from '../push/ceo-name.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { annotatedGapItems } from './agent-test-runs.ts';
import { addBacklogItemIn } from './backlog.ts';
import { loadManageable } from './cards.ts';
import { identityFieldsFor } from './commit-as.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR, userActor } from './common.ts';
import { effectiveCompletionAction } from './completion.ts';
import { cardConflictAttemptEvents } from './conflict-attempts.ts';
import { excludedCommits } from './dependency-decisions.ts';
import { enqueueHousekeepingAfterFinalize } from './housekeeping.ts';
import { assertNotLocalProject } from './local-repo.ts';
import { advanceLanes, armLaneEvents, mergeCheckRoute, queuedEvents } from './merge-check-queue.ts';
import { type PostMergeMerge, queuePostMergeRun } from './post-merge-suites.ts';
import { qaOpenEvents } from './qa.ts';
import { finalizeNext, qaAssignee } from './qa-flow.ts';
import { affinityEvent } from './question-flow.ts';
import { finalizeFailureText, isRealConflict, rebaseConflictEvents } from './rebase.ts';
import { isHighRisk, riskOf } from './review-risk.ts';
import { spawnCardEvent } from './spawn.ts';
import { landingBinding, landingCheck, landingLapseEvents, unboundLandingText } from './verdict-binding.ts';

/** A large-tier merge, the kind that waits for the manager unless the owner's project setting lets it through. */
export const isLargeMerge = (card: Row, action: StoredCompletionAction): boolean =>
  action === 'merge' && card.risk_tier === 'large';

/**
 * A merge of a change the reviewer rated high risk (backlog #70): waits for the manager unless the owner turned off
 * owner approval for high-risk cards.
 */
export const isHighRiskMerge = (card: Row, action: StoredCompletionAction): boolean =>
  action === 'merge' && isHighRisk(card);

export type MergeGate = 'none' | 'approval' | 'waived' | 'waived_high_risk' | 'waived_involvement';

/**
 * Does finalizing `card` with `action` wait for the manager's desk approval? `waived`: it is a large merge but the
 * project's "merge large changes without my approval" setting (owner only, default off) skips the approval.
 * `waived_high_risk`: a high-risk merge the project's owner approval for high-risk cards (owner only, default on) lets
 * through; the full review already ran.
 */
export async function mergeGate(
  db: Queryable,
  card: Row,
  action: StoredCompletionAction,
): Promise<MergeGate> {
  // S-B1: an agent that built this card is set to ask before its work lands (merge, branch push or pull request): always the
  // manager's approval, whatever the size, and the project's switches do not apply. This gate is checked first: the lean team's
  // owner approval step below does not stand in for it (the gate applies whatever the workflow).
  if (await builderGatedForLanding(db, card)) return 'approval';
  // lean team: the owner approved (or the policy waived it) at the approval step after the review, bound to the reviewed
  // commit; the merge does not ask again (the lapse check below guards the commit).
  if (await hasOwnerApprovalStep(db, card)) return 'none';
  const high = isHighRiskMerge(card, action);
  const large = isLargeMerge(card, action);
  if (!high && !large) return 'none';
  const p = await one(
    db,
    'SELECT merge_large_without_approval, owner_approval_high_risk FROM projects WHERE id=$1',
    [card.project_id],
  );
  const sw = ownerApprovalSwitchesOf(p ?? {});
  // The owner's involvement level (GW2-07): Ada and the team merge reviewed work without asking. A high-risk merge is
  // waived by the sensitive-code switch, a large one by the level (Hands-off and Check-ins); both need an active CEO.
  // Each approval the project asks for is handed over by its own rule: a card both large and high-risk needs both, and at
  // Hands-on the large-merge approval stays the owner's whatever the sensitive-code switch says.
  const needHigh = high && sw.highRisk;
  const needLarge = large && sw.large;
  if (needHigh && (await involvementSwitch(db, card.org_id, 'sensitive_code')) !== 'ada') return 'approval';
  if (needLarge && (await involvementLevelOf(db, card.org_id)) === 'hands_on') return 'approval';
  if (needHigh || needLarge) return 'waived_involvement';
  return high ? 'waived_high_risk' : 'waived';
}

/** Which project switch a gate's waiver comes from (null: no waiver). */
export const gateWaiver = (g: MergeGate): 'large' | 'high_risk' | 'involvement' | null =>
  g === 'waived'
    ? 'large'
    : g === 'waived_high_risk'
      ? 'high_risk'
      : g === 'waived_involvement'
        ? 'involvement'
        : null;

/** The thread text of a merge that skipped the desk approval; `ceoName` is the CEO's configured name. */
export const waiverText = (w: 'large' | 'high_risk' | 'involvement', ceoName = DEFAULT_CEO_NAME): string =>
  w === 'involvement'
    ? `merged without asking you: your involvement level lets ${ceoName} and the team merge reviewed work`
    : w === 'high_risk'
      ? 'merged without owner approval: the project turned off owner approval for high-risk cards'
      : 'merged without manager approval (project setting)';

/** Is an agent that worked on the card (built or last touched it) gated on the `merge_push` class? */
export async function builderGatedForLanding(db: Queryable, card: Row): Promise<boolean> {
  const ids = [card.original_builder_agent_id, card.last_agent_id].filter(Boolean);
  if (ids.length === 0) return false;
  return !!(await one(
    db,
    `SELECT 1 FROM agent_action_gates WHERE action_class='merge_push' AND agent_id = ANY($1::uuid[])`,
    [ids],
  ));
}

/** Does the card's workflow have the owner approval step after the review (lean team)? */
export async function hasOwnerApprovalStep(db: Queryable, card: Row): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 FROM workflow_stages WHERE workflow_version_id=$1 AND stage_id='owner_approval'`,
    [card.workflow_version_id],
  ));
}

/**
 * The owner's approval is bound to the reviewed commit. When the branch is at another commit than the one the owner
 * approved, the approval no longer counts: nothing is merged and the card returns to the approval step.
 */
export async function ownerApprovalLapse(
  db: Queryable,
  card: Row,
): Promise<{ approvedSha: string; actualSha: string; codePaths?: string[]; reason?: string } | null> {
  if (card.owner_approval_required !== true || !card.head_sha || !card.owner_approved_sha) return null;
  if (card.owner_approved_sha === card.head_sha) return null;
  if (!(await hasOwnerApprovalStep(db, card))) return null;
  const cause = (card.approval as { lapseCause?: Record<string, unknown> } | null)?.lapseCause;
  const known = cause && cause.from === card.owner_approved_sha && cause.to === card.head_sha;
  return {
    approvedSha: card.owner_approved_sha as string,
    actualSha: card.head_sha as string,
    ...(known && Array.isArray(cause.codePaths) && cause.codePaths.length > 0
      ? { codePaths: cause.codePaths as string[] }
      : {}),
    ...(known && typeof cause.reason === 'string' ? { reason: cause.reason } : {}),
  };
}

/** The events that send a card whose approval lapsed back to the approval step (the caller appends them). */
export function ownerApprovalLapsedEvents(
  card: Row,
  lapse: { approvedSha: string; actualSha: string; codePaths?: string[]; reason?: string },
): AppendInput[] {
  const why = lapse.codePaths?.length
    ? ` Code changed: ${pathListText(lapse.codePaths)}.`
    : lapse.reason
      ? ` The changes could not be judged, so the approval lapsed: ${lapse.reason}.`
      : '';
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'OwnerApprovalLapsed',
        payload: {
          cardId: card.id,
          approvedSha: lapse.approvedSha,
          actualSha: lapse.actualSha,
          fromStage: card.stage,
          ...(lapse.codePaths?.length ? { codePaths: lapse.codePaths.slice(0, 50) } : {}),
          ...(lapse.reason ? { reason: lapse.reason.slice(0, 500) } : {}),
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    },
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      `The owner approved ${lapse.approvedSha.slice(0, 10)} but ${card.ref} is at ${lapse.actualSha.slice(0, 10)} now: the approval no longer counts and nothing was merged. The card is back at the owner approval for the new commit.${why}`,
    ),
  ];
}

/**
 * What a pull request or merge of the card is called (backlog #65, intake cards): the ticket part of the PR branch name
 * (`ABC-1`, `web-12`; the card ref without a client ticket), the work reference for an intake card, and the title and
 * body clients read. The ticket comes from the card's work reference; `intakeKey` (the intake's external key) is a
 * fallback for cards whose fields carry no ticket. A non-intake card gets exactly `{ ticket: ref, prTitle: title,
 * prBody: title }`; the internal ref never appears in an intake card's title or body.
 */
export function finalizeNaming(
  card: { ref: string; title: string; fields?: unknown },
  intakeKey?: string | null,
): Pick<FinalizeExecutePayload, 'ticket' | 'workRef' | 'isClientRef' | 'prTitle' | 'prBody'> {
  const fields = (card.fields && typeof card.fields === 'object' ? card.fields : {}) as Record<
    string,
    unknown
  >;
  const fromIntake =
    !cardTicketRef(fields) && intakeKey?.trim() ? { ...fields, externalRef: intakeKey } : fields;
  const wr = workReference({ ref: card.ref, fields: fromIntake });
  const client = guardsInternalRef(wr, card.ref);
  const ticket = (client && wr.ticket && ticketBranchPart(wr.ticket)) || card.ref;
  return {
    ticket,
    ...(client ? { workRef: wr.ref, isClientRef: true } : {}),
    prTitle: clientChangeTitle(wr, card.ref, card.title),
    prBody: client ? replaceInternalRef(card.title, card.ref, wr.ref) : card.title,
  };
}

/**
 * Why the card may not land now because of its order (null when it may): a dependency of any kind that has not landed,
 * or a dependency that landed after the card was verified ahead of it (it is checked again with that code first).
 */
export async function orderGateRefusal(
  db: Queryable,
  card: Row,
): Promise<{
  code: 'dependency_decision_open' | 'stacked_unlanded' | 'waits_for_dependency' | 'dependency_recheck_due';
  message: string;
} | null> {
  const g = await orderGate(db, card as { id: string });
  if (g.decisions.length)
    return {
      code: 'dependency_decision_open',
      message: `${card.ref} waits for a decision on cancelled ${g.decisions.map((d) => d.cancelledRef).join(', ')}${
        g.decisions.some((d) => d.state === 'rebuild_pending')
          ? ' (its branch is being rebuilt without that code)'
          : ''
      }: it does not merge until then`,
    };
  if (g.stackedOn)
    return {
      code: 'stacked_unlanded',
      message: `${card.ref} is built on ${g.stackedOn.ref}'s branch: it is moved onto the working branch and checked again after ${g.stackedOn.ref} has landed, and only then merged`,
    };
  if (g.waitingFor.length)
    return {
      code: 'waits_for_dependency',
      message: `${card.ref} waits for ${dependencyRefs(g.waitingFor)} to land before it merges`,
    };
  if (g.recheck.length)
    return {
      code: 'dependency_recheck_due',
      message: `${dependencyRefs(g.recheck)} landed after ${card.ref} was reviewed: ${card.ref} is checked again with that code before it merges`,
    };
  return null;
}

/** `finalize.execute` for the card's home workstation (the runner executes the completion action; no agent). */
export async function queueExecute(
  tx: Tx,
  card: Row,
  action: CompletionAction,
  opts: { expectedSha?: string | undefined } = {},
): Promise<string> {
  const payload = await finalizePayload(tx, card, action, opts);
  await enqueueRunnerCommand(tx, card.home_workstation_id, 'finalize.execute', payload as never);
  return card.home_workstation_id;
}

/** What the runner needs to land the card (`finalize.execute`, or one card of a merge-check landing). */
export async function finalizePayload(
  tx: Tx,
  card: Row,
  action: CompletionAction,
  opts: { expectedSha?: string | undefined } = {},
): Promise<FinalizeExecutePayload> {
  // Every landing path comes here: a card never lands before a card it depends on, nor untested after it landed.
  const held = await orderGateRefusal(tx, card);
  if (held) throw conflict(held.code, held.message);
  if (!card.home_workstation_id || !card.repo_id || !card.branch_name)
    throw conflict('no_worktree', 'the card has no worktree on a computer to finalize from');
  const repo = (await one(tx, 'SELECT * FROM project_repos WHERE id=$1', [card.repo_id])) as Row;
  const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
  // The branch a pull request goes out under: the one used before (rework updates the same pull request), else
  // <prefix>/<ticket>. The local card branch keeps its name.
  const earlier = (card.finalize_result ?? {}) as { pushedBranch?: string };
  const intake = (await one(
    tx,
    `SELECT i.external_key FROM intake_cards ic JOIN intakes i ON i.id = ic.intake_id
      WHERE ic.card_id=$1 AND i.external_key IS NOT NULL ORDER BY ic.created_at LIMIT 1`,
    [card.id],
  )) as { external_key: string } | null;
  const naming = finalizeNaming(
    card as { ref: string; title: string; fields?: unknown },
    intake?.external_key,
  );
  const payload: FinalizeExecutePayload = {
    cardId: card.id,
    ref: card.ref,
    title: card.title,
    projectKey: project.key,
    projectId: project.id,
    action,
    repoId: repo.id,
    remoteUrlNormalized: repo.remote_url_normalized,
    baseBranch: card.base_branch ?? repo.working_branch ?? project.working_branch,
    branchName: card.branch_name,
    prBranchPrefix: project.pr_branch_prefix || DEFAULT_PR_BRANCH_PREFIX,
    ticket: naming.ticket,
    ...(naming.isClientRef ? { workRef: naming.workRef, isClientRef: true } : {}),
    ...(earlier.pushedBranch && isSafeGitRef(earlier.pushedBranch)
      ? { remoteBranch: earlier.pushedBranch }
      : {}),
    worktreePath: card.worktree_path ?? null,
    // What clients read (backlog #65): the ticket key when the card came from a ticket, a plain title, no card ref.
    prTitle: naming.prTitle,
    prBody: naming.prBody,
    ...(repo.forge_kind ? { forge: repo.forge_kind } : {}),
    ...(await identityFieldsFor(tx, project.id, card.home_workstation_id)),
    // lean team: the runner lands only the commit that was reviewed (and approved).
    // A passkey approval is for one commit: the runner lands that one and no other.
    ...(opts.expectedSha
      ? { expectedSha: opts.expectedSha }
      : card.head_sha && card.build_evidence
        ? { expectedSha: card.head_sha as string }
        : {}),
  };
  // A cancelled card's commit the branch was built on: the runner refuses to land a branch that still carries it.
  const excluded = await excludedCommits(tx, card.id);
  if (excluded.length) payload.excludedCommits = excluded;
  return payload;
}

/**
 * A large merge waits for the manager: the desk approval, `FinalizeApprovalRequested` and a note on the card thread
 * (used by the manager's Finalize button and by the BA's `aom finalize`).
 */
export function mergeApprovalEvents(
  card: Row,
  action: CompletionAction,
  who: { requestedBy: string; actor: AppendInput['actor']; by: string; gatedLanding?: boolean },
): { deskItemId: string; events: AppendInput[] } {
  const gatedLanding = who.gatedLanding === true;
  const scope = projectScope(card.org_id, card.project_id);
  const deskItemId = randomUUID();
  return {
    deskItemId,
    events: [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'approval',
            subkind: DESK_SUBKIND.largeMerge,
            title: `Approve merge of ${card.ref}: ${card.title}`,
            body: `${gatedLanding ? `The agent that built ${card.ref} is set to ask before its work lands. ` : ''}${isHighRisk(card) ? `${card.ref} was rated HIGH risk by the reviewer (${riskOf(card)?.analysis.slice(0, 600) ?? ''}). ` : ''}${card.ref} is a ${card.risk_tier === 'large' ? 'large change (two reviewers approved)' : 'change'}. ${action === 'merge' ? `Approving merges ${card.branch_name} into the working branch (${card.base_branch ?? 'main'}); the Guildwise app does it, then a full E2E suite runs on the result.` : `Approving lets the Guildwise app land it as a ${action === 'pr' ? 'pull request' : 'pushed branch'}.`}`,
            options: [],
            blocking: false,
            pinned: true,
            cardId: card.id,
            projectId: card.project_id,
            affectedCardIds: [card.id],
            askedBy: { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'FinalizeApprovalRequested',
          payload: { cardId: card.id, action, deskItemId, requestedBy: who.requestedBy },
        },
        actor: who.actor,
        scope,
      },
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `Finalize (merge) requested by ${who.by}; waiting for the manager's approval on the desk.`,
      ),
    ],
  };
}

/**
 * The required items finalize would skip (empty: no gate). `fresh`: a checklist sent with this finalize (the BA's),
 * else the one stored on the card. A card with no checklist (a legacy card, an older runner, no review stage) is not gated.
 */
export async function requirementGap(
  db: Queryable,
  card: Row,
  fresh?: RequirementChecklist,
): Promise<ChecklistItem[]> {
  let items: ChecklistItem[] | undefined = fresh?.items;
  if (!items) {
    const stored = RequirementChecklistSchema.safeParse(card.requirement_checklist);
    items = stored.success ? stored.data.items : undefined;
  }
  if (!items?.length) return [];
  const agreedTexts = new Set<string>(
    ((card.requirement_agreements ?? []) as { text?: string }[]).flatMap((a) => (a.text ? [a.text] : [])),
  );
  const refs = [
    ...new Set(items.flatMap((i) => (i.verdict === 'deferred' && i.agreement ? [i.agreement.trim()] : []))),
  ].filter((r) => /^[0-9a-f-]{36}$/i.test(r));
  const agreedRefs = new Set<string>();
  if (refs.length > 0) {
    // Only an item a person answered counts: never a dismissal, a refusal, or a requirement gap the owner kept open.
    const agreed = `d.status = 'answered' AND d.answered_by IS NOT NULL
          AND COALESCE(d.answer_option, '') NOT IN ('rejected', 'dismissed')
          AND (d.subkind IS DISTINCT FROM $3 OR d.answer_option = 'approved')
          AND (d.card_id = $2 OR $2 = ANY(d.affected_card_ids))`;
    const found = await rows(
      db,
      `SELECT d.id::text AS ref FROM desk_items d
        WHERE d.id::text = ANY($1::text[]) AND ${agreed}
       UNION
       SELECT l.id::text AS ref FROM ledger_entries l JOIN desk_items d ON d.id = l.source_desk_item_id
        WHERE l.id::text = ANY($1::text[]) AND ${agreed}`,
      [refs, card.id, DESK_SUBKIND.requirementGap],
    );
    for (const r of found) agreedRefs.add(String(r.ref).toLowerCase());
  }
  return missingRequired(
    items.map((i) => (i.agreement ? { ...i, agreement: i.agreement.trim().toLowerCase() } : i)),
    agreedTexts,
    agreedRefs,
  );
}

/** The Desk item body: one line per missing item, then what each answer does. */
function requirementGapBody(ref: string, missing: ChecklistItem[]): string {
  return [
    ...missing.map(
      (m) =>
        `- [${m.kind === 'acceptance' ? 'acceptance criterion' : 'requirement'}] ${m.text}: ${m.verdict === 'deferred' ? 'deferred' : 'not met'}, ${m.reason}`,
    ),
    '',
    `Finish anyway finalizes ${ref} as usual and files one backlog item per line above, linked to ${ref}. Keep it open sends ${ref} back to Build.`,
  ].join('\n');
}

/**
 * Identity of a missing list, to tell whether an open Desk item still asks about the same items: a gap added, removed,
 * reordered or reworded gives another key. Computed from the stored list, never stored itself; short enough for a URL
 * or a CLI flag. "Finish anyway" and the CEO's finish with a gap send the key of the list they decided on.
 */
export function gapListKey(missing: readonly ChecklistItem[]): string {
  const id = JSON.stringify(missing.map((m) => [m.kind, m.text, m.verdict, m.reason]));
  return createHash('sha256').update(id).digest('hex').slice(0, 24);
}

/** The missing list a requirement-gap Desk item asks about. */
export const gapListOf = (item: Row): ChecklistItem[] =>
  ((item.data as { missing?: ChecklistItem[] } | null)?.missing ?? []) as ChecklistItem[];

/**
 * When the item's gap list was last set: its creation, or the last rewrite (`DeskItemUpdated`, which only the
 * requirement-gap rewrite emits for this item). Never `updated_at`, which an annotation or an escalation also moves.
 */
export async function gapListedAt(db: Queryable, item: Row): Promise<Date> {
  const created = new Date(item.created_at as string | Date);
  const last = await one(
    db,
    `SELECT max(created_at) AS at FROM events WHERE stream_id=$1 AND type='DeskItemUpdated'`,
    [streamId.desk(item.id as string)],
  );
  const at = last?.at ? new Date(last.at as string | Date) : null;
  return at && at > created ? at : created;
}

/**
 * The one Desk item that asks the owner whether a card may finish without its missing required items, with
 * `RequirementGapRaised` (the card waits) and a thread note. An item already open for the card is reused: no duplicate.
 */
export async function requirementGapEvents(
  tx: Tx,
  card: Row,
  missing: ChecklistItem[],
  action: CompletionAction,
  who: { requestedBy: string; actor: AppendInput['actor']; via: 'ba' | 'manager' },
): Promise<{ deskItemId: string; events: AppendInput[] }> {
  const scope = projectScope(card.org_id, card.project_id);
  // "Would finish without" never names a test the test service can run: only the title and body are marked, the
  // stored items (what "Finish anyway" files) stay as they are.
  const shown = await annotatedGapItems(tx, card, missing);
  const title = requirementGapTitle(card.ref, shown);
  const body = requirementGapBody(card.ref, shown);
  const open = await one(
    tx,
    `SELECT id, data FROM desk_items WHERE card_id=$1 AND subkind=$2 AND status='open' ORDER BY created_at LIMIT 1`,
    [card.id, DESK_SUBKIND.requirementGap],
  );
  if (open) {
    // Re-hold the card on the item that is still open (the manager may have moved it meanwhile): no second item. When
    // the missing items changed (a rework, a new checklist), the item is rewritten first: the owner decides on the
    // current list, and "Finish anyway" files and agrees to exactly that list.
    const changed = gapListKey(gapListOf(open)) !== gapListKey(missing);
    return {
      deskItemId: open.id as string,
      events: [
        ...(changed
          ? [
              {
                streamId: streamId.desk(open.id as string),
                event: {
                  type: 'DeskItemUpdated' as const,
                  payload: { deskItemId: open.id as string, title, body, data: { missing } },
                },
                actor: SYSTEM_ACTOR,
                scope,
              },
            ]
          : []),
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'RequirementGapRaised',
            payload: {
              cardId: card.id,
              deskItemId: open.id as string,
              action,
              missing,
              requestedBy: who.requestedBy,
              via: who.via,
            },
          },
          actor: who.actor,
          scope,
        },
        ...(changed
          ? [
              cardMessage(
                card,
                { kind: 'system' },
                'system',
                `${title} The open decision on the Desk now lists these.`,
              ),
            ]
          : []),
      ],
    };
  }
  const deskItemId = randomUUID();
  return {
    deskItemId,
    events: [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'approval',
            subkind: DESK_SUBKIND.requirementGap,
            title,
            body,
            options: [],
            blocking: false,
            pinned: true,
            cardId: card.id,
            projectId: card.project_id,
            affectedCardIds: [card.id],
            askedBy: { kind: 'system' },
            subjectKey: `requirement_gap:${card.id}`,
            data: { missing },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'RequirementGapRaised',
          payload: {
            cardId: card.id,
            deskItemId,
            action,
            missing,
            requestedBy: who.requestedBy,
            via: who.via,
          },
        },
        actor: who.actor,
        scope,
      },
      cardMessage(card, { kind: 'system' }, 'system', `${title} The decision is on the Desk.`),
    ],
  };
}

/**
 * What both finalize paths do once every gate before the merge has passed: the merge approval when the merge gate asks
 * for it, else `finalize.execute` for the runner with `FinalizeRequested` and a thread note. `text` words the note per
 * caller (the manager's button, the BA, the owner's "Finish anyway"). Throws when the card has no worktree.
 */
export async function finalizeTail(
  tx: Tx,
  card: Row,
  action: CompletionAction,
  who: { requestedBy: string; actor: AppendInput['actor']; by: string },
  text: (waiver: 'large' | 'high_risk' | 'involvement' | null, ceoName: string) => string,
  opts: { expectedSha?: string | undefined; now: Date },
): Promise<{
  state: 'awaiting_approval' | 'running' | 'checking';
  deskItemId: string | null;
  events: AppendInput[];
  workstationId?: string;
}> {
  const scope = projectScope(card.org_id, card.project_id);
  const gate = await mergeGate(tx, card, action);
  const waiver = gateWaiver(gate);
  // The involvement waiver names the CEO by the configured name.
  const name = waiver === 'involvement' ? await ceoName(tx, card.org_id) : DEFAULT_CEO_NAME;
  if (gate === 'approval') {
    const approval = mergeApprovalEvents(card, action, {
      requestedBy: who.requestedBy,
      actor: who.actor,
      by: who.by,
      gatedLanding: await builderGatedForLanding(tx, card),
    });
    return { state: 'awaiting_approval', deskItemId: approval.deskItemId, events: approval.events };
  }
  const involvement = waiver === 'involvement' ? [await involvementMergeDecision(tx, card, action)] : [];
  // The merge check: the card waits in the queue of its working branch and lands only when the check is green.
  const route = await mergeCheckRoute(tx, card, action);
  if (route.mode === 'queue' && route.lane)
    return {
      state: 'checking',
      deskItemId: null,
      events: [
        ...(await queuedEvents(
          tx,
          card,
          action,
          route.lane,
          {
            requestedBy: who.requestedBy,
            actor: who.actor,
            waiver,
            text: text(waiver, name),
            expectedSha: opts.expectedSha,
          },
          opts.now,
        )),
        ...involvement,
      ],
    };
  const workstationId = await queueExecute(tx, { ...card, completion_action: action }, action, {
    expectedSha: opts.expectedSha,
  });
  const routeNote = route.mode === 'direct' ? route.note : null;
  // the lane's first job on the working branch alone goes to the same workstation; once green, cards wait for the check
  const arming = route.arm ? await armLaneEvents(tx, route.arm.lane, route.arm.workstationId, opts.now) : [];
  return {
    state: 'running',
    deskItemId: null,
    workstationId,
    events: [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'FinalizeRequested',
          payload: {
            cardId: card.id,
            action,
            requestedBy: who.requestedBy,
            ...(waiver ? { withoutApproval: true, waiver } : {}),
          },
        },
        actor: who.actor,
        scope,
      },
      cardMessage(card, { kind: 'system' }, 'system', text(waiver, name)),
      ...(routeNote ? [cardMessage(card, { kind: 'system' }, 'system', `${card.ref}: ${routeNote}.`)] : []),
      ...involvement,
      ...arming,
    ],
  };
}

/** The record of a merge the owner's involvement level let through (what, why and the change to show). */
async function involvementMergeDecision(tx: Tx, card: Row, action: CompletionAction): Promise<AppendInput> {
  const high = isHighRiskMerge(card, action as StoredCompletionAction);
  const level = await involvementLevelOf(tx, card.org_id);
  return {
    streamId: streamId.ceo(card.org_id),
    event: {
      type: 'InvolvementDecisionTaken',
      payload: {
        decisionId: randomUUID(),
        orgId: card.org_id,
        projectId: card.project_id,
        cardId: card.id,
        section: 'decided',
        matter: high ? 'sensitive_code' : 'section3:large_merge',
        basis: high ? 'switch' : 'level',
        level,
        what: `Merged ${card.ref ?? 'a card'} (${action}) without asking you`,
        why: high
          ? `The card changes sensitive code; your involvement settings let ${await ceoName(tx, card.org_id)} and the team merge it after the full review.`
          : 'A large merge is reported, not asked, at your involvement level; the full review had already run.',
        subject: { kind: 'card', id: card.id, label: String(card.title ?? card.ref ?? '').slice(0, 300) },
        change: { kind: 'card_diff', cardId: card.id },
        reversible: false,
      },
    },
    actor: SYSTEM_ACTOR,
    scope: projectScope(card.org_id, card.project_id),
  };
}

export interface FinalizeOutcome {
  cardId: string;
  ref: string;
  state: 'awaiting_approval' | 'running' | 'checking';
  action: CompletionAction;
  deskItemId: string | null;
  /** Why the card waits for the owner instead of finalizing, when it is not the merge approval. `verdict_lapsed`: the
   * review or test verdict is for another commit; nothing was queued and the card went back. `verdict_unbound`: the
   * review of a classic card recorded no commit at all; nothing was queued and the card stays where it is. */
  gate?: 'requirement_gap' | 'verdict_lapsed' | 'verdict_unbound';
}

/**
 * Manager triggers finalize (docs/ARCHITECTURE.md section 24.22: until the BA exists in M7 the manager does it by
 * hand). Small cards go straight to the runner; a large-tier merge waits for a desk approval.
 */
export async function requestFinalize(
  ctx: Ctx,
  user: AuthSession['user'],
  idOrRef: string,
  req: FinalizeCardRequest,
): Promise<FinalizeOutcome> {
  let workstationId: string | null = null;
  const out = await withAppendTx(ctx.pool, async (tx): Promise<FinalizeOutcome> => {
    const card = await loadManageable(tx, user, idOrRef);
    if (card.stage !== 'finalize' || card.status !== 'queued' || card.claim_id)
      throw conflict('not_finalizable', 'only a card waiting in Finalize can be finalized');
    const inherited = await effectiveCompletionAction(tx, card);
    const action: CompletionAction | null = req.action ?? inherited;
    if (!action) throw conflict('no_completion_action', 'the card has no completion action');
    const held = await orderGateRefusal(tx, card);
    if (held) throw conflict(held.code, held.message);
    // code kept on a computer has no pull requests: never queue one against the local origin
    if (action === 'pr') await assertNotLocalProject(tx, card.project_id);
    // The review and test verdicts are for one commit: a branch that moved since goes back, nothing is landed.
    // Classic workflows also fail closed on a review with no commit and land only the bound commit.
    const check = landingCheck(card, await landingBinding(tx, card));
    if (check.kind === 'lapsed') {
      await ctx.store.append(await landingLapseEvents(tx, card, check), { tx });
      return {
        cardId: card.id,
        ref: card.ref,
        state: 'awaiting_approval',
        action,
        deskItemId: null,
        gate: 'verdict_lapsed',
      };
    }
    if (check.kind === 'unbound') {
      await ctx.store.append(
        [cardMessage(card, { kind: 'system' }, 'system', unboundLandingText(card.ref))],
        {
          tx,
        },
      );
      return {
        cardId: card.id,
        ref: card.ref,
        state: 'awaiting_approval',
        action,
        deskItemId: null,
        gate: 'verdict_unbound',
      };
    }
    const lapse = await ownerApprovalLapse(tx, card);
    if (lapse) {
      await ctx.store.append(ownerApprovalLapsedEvents(card, lapse), { tx });
      return { cardId: card.id, ref: card.ref, state: 'awaiting_approval', action, deskItemId: null };
    }
    const scope = projectScope(card.org_id, card.project_id);
    const events: AppendInput[] = [];
    // Choosing what the card would get anyway stores nothing: only a different landing is a card-level override.
    if (action !== inherited)
      events.push({
        streamId: streamId.card(card.id),
        event: { type: 'CardUpdated', payload: { cardId: card.id, changes: { completionAction: action } } },
        actor: userActor(user.id),
        scope,
      });
    // The requirement checklist gate (GWP-114): the owner decides whether the card may finish without a required item.
    const missing = await requirementGap(tx, card);
    if (missing.length > 0) {
      const gap = await requirementGapEvents(tx, card, missing, action, {
        requestedBy: user.id,
        actor: userActor(user.id),
        via: 'manager',
      });
      await ctx.store.append([...events, ...gap.events], { tx });
      return {
        cardId: card.id,
        ref: card.ref,
        state: 'awaiting_approval',
        action,
        deskItemId: gap.deskItemId,
        gate: 'requirement_gap',
      };
    }
    const tail = await finalizeTail(
      tx,
      card,
      action,
      { requestedBy: user.id, actor: userActor(user.id), by: user.displayName },
      (waiver, name) =>
        `Finalize (${action}) requested by ${user.displayName}${waiver ? `: ${waiverText(waiver, name)}` : ''}.`,
      { expectedSha: check.expectedSha, now: ctx.clock.now() },
    );
    events.push(...tail.events);
    await ctx.store.append(events, { tx });
    if (tail.workstationId) workstationId = tail.workstationId;
    return {
      cardId: card.id,
      ref: card.ref,
      state: tail.state,
      action,
      deskItemId: tail.deskItemId,
    };
  });
  if (workstationId) await ctx.services.gateway.deliverPending(workstationId);
  if (out.state === 'checking') await advanceLanes(ctx);
  return out;
}

/**
 * A landing that cannot happen because of the card's order (a desk approval, or a green merge check): the finalize
 * attempt ends (`FinalizeFailed`, the card returns to the Finalize queue, where the dispatcher holds it until its order
 * allows), with a note on the thread. `deskItemId` is the refused approval, when there is one.
 */
export function orderHeldEvents(
  card: Row,
  action: CompletionAction,
  message: string,
  deskItemId: string | null,
  actor: AppendInput['actor'],
  scope: AppendInput['scope'],
  extra = '',
): AppendInput[] {
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'FinalizeFailed',
        payload: {
          cardId: card.id,
          action,
          error: message,
          conflictedFiles: [],
          ...(deskItemId ? { deskItemId } : {}),
        },
      },
      actor,
      scope,
    },
    cardMessage(card, { kind: 'system' }, 'system', `Not merged: ${message}.${extra ? ` ${extra}` : ''}`),
  ];
}

/** Desk resolution of a large-merge approval (called inside the desk resolve transaction). */
export async function resolveLargeMergeIn(
  ctx: Ctx,
  tx: Tx,
  user: { id: string; displayName?: string },
  item: Row,
  resolution: 'approved' | 'rejected' | 'acknowledged' | 'dismissed',
  note?: string,
  opts: { expectedSha?: string | undefined } = {},
): Promise<string | null> {
  const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [item.card_id]);
  if (!card || card.status !== 'waiting' || card.finalize_state !== 'awaiting_approval') return null;
  const action = (card.finalize_action ?? (await effectiveCompletionAction(tx, card))) as CompletionAction;
  const scope = projectScope(card.org_id, card.project_id);
  if (resolution === 'approved') {
    const held = await orderGateRefusal(tx, card);
    if (held) {
      await ctx.store.append(
        orderHeldEvents(card, action, held.message, item.id, userActor(user.id), scope),
        { tx },
      );
      return null;
    }
    // The approval waited, so the verdicts are checked again (lean and classic); a classic landing is bound to their commit.
    let expectedSha = opts.expectedSha;
    if (!expectedSha) {
      const check = landingCheck(card, await landingBinding(tx, card));
      if (check.kind === 'lapsed') {
        await ctx.store.append(await landingLapseEvents(tx, card, check), { tx });
        return null;
      }
      if (check.kind === 'unbound') {
        // nothing to bind the landing to: the approval cannot be used, the card leaves the waiting state as on a rejection
        await ctx.store.append(
          [
            {
              streamId: streamId.card(card.id),
              event: {
                type: 'FinalizeFailed',
                payload: {
                  cardId: card.id,
                  action,
                  error: unboundLandingText(card.ref),
                  conflictedFiles: [],
                  deskItemId: item.id,
                },
              },
              actor: userActor(user.id),
              scope,
            },
            cardMessage(card, { kind: 'system' }, 'system', unboundLandingText(card.ref)),
          ],
          { tx },
        );
        return null;
      }
      expectedSha = check.expectedSha;
    }
    const route = await mergeCheckRoute(tx, card, action);
    if (route.mode === 'queue' && route.lane) {
      await ctx.store.append(
        await queuedEvents(
          tx,
          card,
          action,
          route.lane,
          {
            requestedBy: user.id,
            actor: userActor(user.id),
            waiver: null,
            text: 'Merge approved on the desk.',
            expectedSha,
          },
          ctx.clock.now(),
        ),
        { tx },
      );
      return null;
    }
    const ws = await queueExecute(tx, card, action, { expectedSha });
    const arming = route.arm
      ? await armLaneEvents(tx, route.arm.lane, route.arm.workstationId, ctx.clock.now())
      : [];
    await ctx.store.append(
      [
        {
          streamId: streamId.card(card.id),
          event: { type: 'FinalizeRequested', payload: { cardId: card.id, action, requestedBy: user.id } },
          actor: userActor(user.id),
          scope,
        },
        cardMessage(
          card,
          { kind: 'system' },
          'system',
          'Merge approved on the desk; the Guildwise app is merging.',
        ),
        ...arming,
      ],
      { tx },
    );
    return ws;
  }
  await ctx.store.append(
    [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'FinalizeFailed',
          payload: {
            cardId: card.id,
            action,
            error: `Merge not approved${note ? `: ${note}` : ''}`,
            conflictedFiles: [],
            deskItemId: item.id,
          },
        },
        actor: userActor(user.id),
        scope,
      },
    ],
    { tx },
  );
  return null;
}

/** One gap the CEO finishes with, for the missing item at the same index (its rules are checked before this runs). */
export interface GapDecision {
  reasonClass: GapReasonClass;
  reason: string;
  neverRan: boolean;
  checkRun: { id: string; status: string } | null;
}

/**
 * Who decides a requirement gap: the owner on the Desk (no gap rules), or the CEO with one gap decision per missing item.
 * The owner who accepts the CEO's recommendation decides as the owner, with her gaps and her name (`recommendedBy`).
 */
export type GapDecider =
  | { kind: 'owner'; gaps?: readonly GapDecision[]; recommendedBy?: string }
  | { kind: 'ceo'; agentId: string; agentName: string; gaps: readonly GapDecision[] };

/**
 * Desk resolution of a requirement gap (inside the desk resolve transaction). "Finish anyway" (`approved`) records the
 * owner's agreement, files one linked backlog item per missing item, then finalizes as usual. "Keep it open"
 * (`rejected`) sends the card back to Build. Idempotent: a card no longer held by this item is left alone. "Finish
 * anyway" names the list it was decided on (`expectedListKey`, `gapListKey`): none, or another list, is a 409.
 */
export async function resolveRequirementGapIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  item: Row,
  resolution: 'approved' | 'rejected',
  note: string | undefined,
  expectedListKey: string | null,
  decider: GapDecider = { kind: 'owner' },
): Promise<string | null> {
  const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [item.card_id]);
  if (
    !card ||
    card.status !== 'waiting' ||
    card.finalize_state !== 'awaiting_approval' ||
    card.finalize_desk_item_id !== item.id
  )
    return null;
  const scope = projectScope(card.org_id, card.project_id);
  const who = decider.kind === 'ceo' ? decider.agentName : (user.displayName ?? 'The owner');
  const missing = gapListOf(item);
  if (resolution === 'rejected') {
    const builder = (card.original_builder_agent_id ?? card.last_agent_id) as string | null;
    await ctx.store.append(
      [
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'RequirementGapKeptOpen',
            payload: {
              cardId: card.id,
              deskItemId: item.id,
              keptBy: user.id,
              ...(note ? { note: note.slice(0, 2000) } : {}),
            },
          },
          actor: userActor(user.id),
          scope,
        },
        cardMessage(
          card,
          { kind: 'system' },
          'system',
          `${who} kept ${card.ref} open: ${item.title}${note ? ` ${note}` : ''} The card is back in Build.`,
        ),
        ...(builder ? [affinityEvent(ctx, card, builder, 'review')] : []),
      ],
      { tx },
    );
    return null;
  }
  // The list decided on must be the list of the locked item (a finalize in between rewrites it): checked before any
  // write, so a refusal leaves no follow-up, no gap finish and the item open.
  if (!expectedListKey) throw conflict('gap_list_unconfirmed', GAP_LIST_UNCONFIRMED);
  if (expectedListKey !== gapListKey(missing)) throw conflict('gap_list_changed', GAP_LIST_CHANGED);
  const action = (card.finalize_action ?? (await effectiveCompletionAction(tx, card))) as CompletionAction;
  const held = await orderGateRefusal(tx, card);
  if (held) {
    await ctx.store.append(orderHeldEvents(card, action, held.message, item.id, userActor(user.id), scope), {
      tx,
    });
    return null;
  }
  const gaps: readonly GapDecision[] = decider.gaps ?? [];
  const created: {
    text: string;
    kind: 'requirement' | 'acceptance';
    reason: string;
    backlogItemId: string;
    gapId: string;
    security: boolean;
    neverRan: boolean;
    reasonClass?: GapReasonClass;
    reasonText?: string;
    checkRun?: { id: string; status: string };
  }[] = [];
  for (const [i, m] of missing.entries()) {
    const label = m.kind === 'acceptance' ? 'acceptance criterion' : 'requirement';
    const gap = gaps[i];
    const gapText = gap
      ? `\n\nFinished with a gap: ${GAP_REASON_LABEL[gap.reasonClass]}. ${gap.reason}${gap.checkRun ? `\nCheck run: ${gap.checkRun.id} (${gap.checkRun.status})` : ''}`
      : '';
    const dto = await addBacklogItemIn(
      ctx,
      tx,
      { kind: 'owner', user, cardId: card.id, cardRef: card.ref },
      card.project_id,
      {
        title: `Follow-up to ${card.ref}: ${m.text}`.slice(0, 300),
        description: `${card.ref} (${card.title}) was finished without this ${label}, by ${who}'s decision on the Desk.\n\nReason given at finalize: ${m.reason}${gapText}`,
        priority: 'normal',
        tags: ['follow-up'],
        flagged: false,
      } as never,
    );
    created.push({
      text: m.text,
      kind: m.kind,
      reason: m.reason,
      backlogItemId: dto.id,
      gapId: randomUUID(),
      security: isSecurityItem(m),
      neverRan: isNeverRan(m) || gap?.neverRan === true,
      ...(gap
        ? {
            reasonClass: gap.reasonClass,
            reasonText: gap.reason.slice(0, 1000),
            ...(gap.checkRun ? { checkRun: gap.checkRun } : {}),
          }
        : {}),
    });
  }
  const events: AppendInput[] = [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'RequirementGapAccepted',
        payload: {
          cardId: card.id,
          deskItemId: item.id,
          acceptedBy: user.id,
          decidedBy: decider.kind === 'ceo' ? { kind: 'ceo', agentId: decider.agentId } : { kind: 'owner' },
          items: created,
        },
      },
      actor: userActor(user.id),
      scope,
    },
    gaps.length > 0
      ? cardMessage(
          card,
          { kind: 'system' },
          'system',
          gapFinishNote(card.ref, who, created, decider.kind === 'owner' ? decider.recommendedBy : undefined),
          { gaps: created },
        )
      : cardMessage(
          card,
          { kind: 'system' },
          'system',
          `${who} chose to finish ${card.ref} anyway. Follow-ups on the backlog: ${created.map((c) => c.text).join('; ')}.`,
        ),
  ];
  const fresh = { ...card, finalize_state: null, finalize_desk_item_id: null };
  const check = landingCheck(fresh, await landingBinding(tx, fresh));
  if (check.kind === 'lapsed') {
    await ctx.store.append([...events, ...(await landingLapseEvents(tx, card, check))], { tx });
    return null;
  }
  if (check.kind === 'unbound') {
    await ctx.store.append(
      [...events, cardMessage(card, { kind: 'system' }, 'system', unboundLandingText(card.ref))],
      { tx },
    );
    return null;
  }
  const lapse = await ownerApprovalLapse(tx, fresh);
  if (lapse) {
    await ctx.store.append([...events, ...ownerApprovalLapsedEvents(card, lapse)], { tx });
    return null;
  }
  const tail = await finalizeTail(
    tx,
    fresh,
    action,
    { requestedBy: user.id, actor: userActor(user.id), by: who },
    (waiver, name) =>
      `Finalize (${action}) requested by ${who}${waiver ? `: ${waiverText(waiver, name)}` : ''}.`,
    { expectedSha: check.expectedSha, now: ctx.clock.now() },
  );
  await ctx.store.append([...events, ...tail.events], { tx });
  return tail.workstationId ?? null;
}

/**
 * The thread note of a finish with a gap by the CEO (or by the owner on her recommendation, `recommendedBy`): one line per
 * item with the criterion, the reason class, her reason and the check run (or why none was needed).
 */
export function gapFinishNote(
  ref: string,
  who: string,
  items: readonly {
    text: string;
    kind: 'requirement' | 'acceptance';
    security: boolean;
    neverRan: boolean;
    reasonClass?: GapReasonClass;
    reasonText?: string;
    checkRun?: { id: string; status: string };
  }[],
  recommendedBy?: string,
): string {
  return [
    `${who} finished ${ref} with a gap${recommendedBy ? `, on ${recommendedBy}'s recommendation` : ''}.`,
    ...items.map((c) => {
      const line = gapReasonText({
        reasonClass: c.reasonClass ?? null,
        reason: c.reasonText ?? '',
        checkRun: c.checkRun ?? null,
      });
      const noRun = c.checkRun ? '' : ' No check run (its check ran, not security).';
      return `- [${c.kind === 'acceptance' ? 'acceptance criterion' : 'requirement'}] ${c.text}: ${line}${noRun}`;
    }),
    `Follow-ups on the backlog: ${items.map((c) => c.text).join('; ')}.`,
  ].join('\n');
}

/**
 * Finalize refused an intake card whose commits name its internal ref: `InternalRefInHistory` (back to Build, rework)
 * and a card message that lists the commits and says how to reword them.
 */
export function internalRefEvents(
  card: Row,
  found: NonNullable<FinalizeResult['internalRef']>,
): AppendInput[] {
  const shown = found.commits.slice(0, 10).map((c) => `- ${c.sha.slice(0, 10)} ${c.subject}`);
  const more = found.commits.length > 10 ? [`- and ${found.commits.length - 10} more`] : [];
  const base = card.base_branch ? `origin/${card.base_branch}` : 'the working branch';
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'InternalRefInHistory',
        payload: {
          cardId: card.id,
          stage: card.stage,
          ref: found.ref,
          workRef: found.workRef,
          commits: found.commits,
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    },
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      [
        `Nothing was merged or pushed: these commits on the card branch name ${found.ref}, but this work is ${found.workRef} and its commits must use ${found.workRef} only:`,
        ...shown,
        ...more,
        `Reword them: the last one with git commit --amend -m "${found.workRef}: ..."; older ones with git reset --soft $(git merge-base HEAD ${base}) and one new commit. The card is back in Build.`,
      ].join('\n'),
      { commits: found.commits },
    ),
  ];
}

/**
 * `command.result` of `finalize.execute`: CardFinalized (+ worktree removal and the full-suite card), a rebase
 * conflict back to Rework, or a failure with a desk escalation. Idempotent: only a card still finalizing is touched.
 */
export async function applyFinalizeResult(
  ctx: Ctx,
  workstationId: string,
  cardId: string,
  ok: boolean,
  raw: unknown,
  error?: string,
): Promise<void> {
  const parsed = FinalizeResultSchema.safeParse(raw);
  const result: FinalizeResult | null = parsed.success ? parsed.data : null;
  let postMerge: PostMergeMerge | null = null;
  let finalized = false;
  await withAppendTx(ctx.pool, async (tx) => {
    const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [cardId]);
    if (!card || card.status !== 'waiting' || card.finalize_state !== 'running') return;
    const requested = (card.finalize_action ??
      (await effectiveCompletionAction(tx, card))) as CompletionAction;
    // A protected branch turns a merge into a pull request: record what actually happened.
    const action: CompletionAction =
      ok && result?.ok && result.protectedBranch ? (result.action as CompletionAction) : requested;
    const scope = projectScope(card.org_id, card.project_id);
    const events: AppendInput[] = [];

    if (ok && result?.ok) {
      if (result.protectedBranch) {
        const project = await one(tx, 'SELECT default_completion FROM projects WHERE id=$1', [
          card.project_id,
        ]);
        if (project?.default_completion !== 'pr')
          events.push({
            streamId: streamId.project(card.project_id),
            event: {
              type: 'ProjectUpdated',
              payload: { projectId: card.project_id, changes: { defaultCompletion: 'pr' } },
            },
            actor: SYSTEM_ACTOR,
            scope,
          });
        events.push(
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            'The working branch is protected, so this change is waiting as a pull request for you to merge. New work in this project will arrive the same way.',
          ),
        );
      }
      // With manual QA the card goes to the person who started it instead of straight to done (docs/design/manual-qa.md).
      const next = await finalizeNext(tx, card);
      const assignee = next.toStage === 'done' || next.prReview ? null : await qaAssignee(tx, card);
      // a 'Review on GitHub' stage needs no person: the server reviews the change and routes the card on
      const toStage = next.prReview || assignee ? next.toStage : 'done';
      events.push(
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'CardFinalized',
            payload: {
              cardId: card.id,
              action,
              resultRef: {
                mergeCommit: result.mergeCommit,
                prUrl: result.prUrl,
                pushedBranch: result.pushedBranch,
              },
              toStage,
              ...(toStage !== 'done' && next.workflowVersionId
                ? { workflowVersionId: next.workflowVersionId }
                : {}),
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
        cardMessage(
          card,
          { kind: 'system' },
          'system',
          `Finalized (${action})${result.mergeCommit ? ` at ${result.mergeCommit.slice(0, 10)}` : ''}${result.prUrl ? `: ${result.prUrl}` : ''}${result.pushedBranch ? ` (branch ${result.pushedBranch} pushed)` : ''}.`,
          { resultRef: result },
        ),
      );
      if (assignee && toStage !== 'done')
        events.push(
          ...qaOpenEvents(
            card,
            assignee,
            toStage,
            (await one(tx, 'SELECT display_name FROM users WHERE id=$1', [assignee.userId]))?.display_name ??
              'the person who started it',
          ),
        );
      if (result.notice) {
        const deskItemId = randomUUID();
        events.push({
          streamId: streamId.desk(deskItemId),
          event: {
            type: 'DeskItemCreated',
            payload: {
              deskItemId,
              kind: 'alert',
              subkind: DESK_SUBKIND.prNotice,
              title: `${card.ref}: ${result.notice}`,
              body: `The branch ${result.pushedBranch ?? card.branch_name} was pushed. Open the pull request by hand.`,
              options: [],
              blocking: false,
              pinned: false,
              cardId: card.id,
              projectId: card.project_id,
              affectedCardIds: [],
              askedBy: { kind: 'system' },
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        });
      }
      // Full E2E suite on the resulting branch, for a tester (never blocks anything). The project can switch it off.
      const suiteOn = (
        await one(tx, 'SELECT full_suite_after_finalize AS on FROM projects WHERE id=$1', [card.project_id])
      )?.on;
      // Lean team: the full suite is a manual trigger only; the flag is ignored for a card on that workflow.
      const cardWorkflow = await loadWorkflowById(tx, card.workflow_version_id);
      if (suiteOn !== false && !(cardWorkflow && isLeanTeamWorkflow(cardWorkflow.definition))) {
        const branch =
          action === 'merge' ? (card.base_branch ?? 'main') : (result.pushedBranch ?? card.branch_name);
        const suite = await spawnCardEvent(tx, {
          from: card,
          title: `Full E2E suite after ${card.ref}: ${card.title}`,
          cardType: 'regression',
          origin: 'full_suite',
          stage: 'test',
          status: 'queued',
          scheduled: true,
          parentCardId: card.id,
          fields: {
            context: `Run the full E2E suite on ${branch} after ${card.ref} was finalized (${action}).`,
            platform: 'web',
            suiteBranch: branch,
            // Mock runtime only: the parent's `mock.suite` script drives the suite card's tester shift.
            ...(card.fields?.mock?.suite ? { mock: { test: card.fields.mock.suite } } : {}),
          },
        });
        events.push(suite.event, {
          streamId: streamId.card(card.id),
          event: {
            type: 'FullSuiteStarted',
            payload: { cardId: card.id, branch, suiteCardId: suite.cardId },
          },
          actor: SYSTEM_ACTOR,
          scope,
        });
      }
      // The full unit suites of the repository on the merged head (queued after this transaction).
      if (action === 'merge' && card.repo_id)
        postMerge = {
          orgId: card.org_id,
          projectId: card.project_id,
          repoId: card.repo_id,
          branch: card.base_branch ?? 'main',
          cardId: card.id,
          commit: result.mergeCommit ?? null,
          workstationId,
        };
      if (card.worktree_path)
        await enqueueRunnerCommand(tx, workstationId, 'worktree.remove', {
          repoId: card.repo_id ?? undefined,
          path: card.worktree_path,
          branchName: card.branch_name ?? undefined,
          deleteBranch: action === 'merge' && !!result.mergeCommit,
        });
      finalized = true;
    } else if (ok && result?.headMoved) {
      // lean team: the branch is not at the commit that was reviewed: nothing was landed.
      // The server never observed that commit and cannot judge it: back to Build, also for owner-approval cards.
      // A classic card with no recorded head landed on its reviewed commit (landingCheck).
      const bound = (card.head_sha ?? card.reviewed_sha) as string;
      const actualSha = result.headSha ?? bound;
      events.push(
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'EvidenceLapsed',
            payload: {
              cardId: card.id,
              stage: card.stage,
              expectedSha: bound,
              actualSha,
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
        cardMessage(
          card,
          { kind: 'system' },
          'system',
          // gate-fixes-4: the reviewed commit itself was refused (a commit only on the clone's local base branch):
          // the runner's reason, not "at X but X was reviewed"
          actualSha === bound && result.error
            ? `The reviewed commit ${actualSha.slice(0, 10)} was not landed: ${String(result.error).slice(0, 1500)} The card goes back to Build.`
            : `The card branch is at ${actualSha.slice(0, 10)} but ${String(bound).slice(0, 10)} was reviewed: nothing was merged and the card goes back to Build.`,
        ),
      );
    } else if (ok && result?.internalRef && !result.ok) {
      // An intake card's commits name its internal ref: nothing was pushed or merged; the builder rewords them.
      events.push(...internalRefEvents(card, result.internalRef));
    } else if (ok && result?.conflict && isRealConflict(result.conflictedFiles)) {
      // A conflict only with files: a "conflict" without them (an older runner) or a rebase error takes the failure route.
      const attempt = await cardConflictAttemptEvents(
        ctx,
        tx,
        card,
        workstationId,
        'finalize',
        card.base_branch ?? '',
        result.conflictedFiles ?? [],
      );
      // lean team: a card that was reviewed and approved is not sent back to Build for a merge conflict. DevOps resolves it in
      // a scratch worktree while the card waits in Finalize; the resolution then gets a merge review, which keeps the earlier
      // approvals when it only merged (dispatcher/bottleneck.ts `unparkPass`).
      const held =
        attempt.some((a) => a.event.type === 'ConflictAttemptStarted') &&
        !!getStage(
          (await loadWorkflowById(tx, card.workflow_version_id))?.definition ?? { stages: [] },
          'merge_review',
        );
      if (held)
        events.push(
          {
            streamId: streamId.card(card.id),
            event: { type: 'FinalizeConflictHeld', payload: { cardId: card.id } },
            actor: SYSTEM_ACTOR,
            scope,
          },
          ...attempt,
        );
      else
        events.push(
          ...rebaseConflictEvents(
            card,
            workstationId,
            'finalize',
            card.base_branch ?? '',
            result.conflictedFiles ?? [],
          ),
          ...attempt,
        );
    } else {
      const message = result?.error ?? error ?? 'the completion action failed';
      const text = finalizeFailureText(action, card.base_branch ?? '', result, error);
      const rebaseFailed = !!result?.rebaseError || !!result?.conflict;
      ctx.log.warn({ cardId: card.id, ref: card.ref, action, error: message }, 'finalize failed');
      const deskItemId = randomUUID();
      events.push(
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'FinalizeFailed',
            payload: { cardId: card.id, action, error: message, conflictedFiles: [] },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
        {
          streamId: streamId.desk(deskItemId),
          event: {
            type: 'DeskItemCreated',
            payload: {
              deskItemId,
              kind: 'escalation',
              subkind: DESK_SUBKIND.finalizeFailed,
              title: `Finalize of ${card.ref} failed (${action})`,
              body: rebaseFailed ? text : message,
              options: [],
              blocking: false,
              pinned: true,
              cardId: card.id,
              projectId: card.project_id,
              affectedCardIds: [],
              askedBy: { kind: 'system' },
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
        cardMessage(card, { kind: 'system' }, 'system', text),
      );
    }
    await ctx.store.append(events, { tx });
  });
  ctx.services.dispatcher.trigger();
  await ctx.services.gateway.deliverPending(workstationId);
  // After the finalize's own transaction and caught: queueing the post-merge unit run never fails or holds a finalize.
  if (postMerge)
    await queuePostMergeRun(ctx, postMerge).catch((err) =>
      ctx.log.warn({ err, cardId }, 'post-merge unit run not queued'),
    );
  // Routine housekeeping after the card is done (queued after its worktree.remove): sync and finished-branch cleanup.
  if (finalized) await enqueueHousekeepingAfterFinalize(ctx, cardId);
}
