import {
  BATCH_QUESTION_SUBKIND,
  CEO_DECISION_SUBKIND,
  CEO_PERMISSION_SUBKIND,
  canAnswerCardDeskItem,
  canRunCiManually,
  DESK_LEVEL_TEXT,
  DESK_SUBKIND,
  type DeskCiBlockedRepo,
  type DeskDecision,
  type DeskHistoryEntry,
  type DeskHistoryResponse,
  type DeskItemDto,
  type DeskLevel,
  type DeskLevelReason,
  type DeskListResponse,
  type DigestItemDto,
  deskLevelFields,
  isOrgManager,
  isPhaseDeskSubkind,
  isProjectMember,
  isProjectOwner,
  localCommandOk,
  type OrgRole,
  PR_TIMED_OUT_TWICE_SUBKIND,
  type ProjectRole,
  RELEASE_SIGNATURE_SUBKIND,
  recommendedChoiceOf,
  SIZE_EXCEPTION_SUBKIND,
  SNOOZE_REFUSED_SUBKINDS,
  TOPICS_DESK_SUBKIND,
  UNMAPPED_TICKET_SUBKIND,
  type WaitingOnYou,
  WORKING_BRANCH_SUBKIND,
} from '@aom/shared';
import { setupJobOfItems, setupPageOpenSql } from '../bootstrap/question-sql.ts';
import { passkeyApprovalOf } from '../commands/desk-passkey.ts';
import { gapListKey, gapListOf } from '../commands/finalize.ts';
import { holdDtosByDeskItem, openHoldCount, toolHoldDtosByRequest } from '../commands/workstation-holds.ts';
import { iso, type Queryable, type Row, rows } from '../db/sql.ts';
import { CI_BLOCKED_SUBKIND } from '../delivery/ci-gate.ts';
import { withDecision } from '../desk/choices.ts';
import { userAvatarOf } from '../dto.ts';
import { releaseViewFor } from '../release/approve.ts';
import type { RunnerRegistry } from '../runner-gateway/registry.ts';
import {
  DESK_WAITING_SQL,
  type DeskRelease,
  HELD_CARDS_SQL,
  heldCardStillHeldSql,
  holdOf,
  ORG_TIMEZONE_SQL,
  releaseNote,
} from './desk-attention.ts';
import { digestItemsForDesk } from './digests.ts';
import { phaseDeskBlock } from './phases.ts';

const SELECT = `
SELECT d.*, c.ref AS card_ref, c.title AS card_title, c.stage AS card_stage, c.status AS card_status,
       c.owner_user_id AS card_owner, c.decision_policy AS card_policy, p.key AS project_key, p.merge_large_without_approval AS project_merge_large_ok,
       a.name AS agent_name, qu.display_name AS asked_by_user_name, u.display_name AS answered_by_name, aa.name AS answered_by_agent_name, aa.role_key AS answered_by_agent_role,
       u.avatar_kind, u.avatar_seed, u.avatar_style, u.avatar_image_id,
       (SELECT i.id FROM intakes i WHERE i.mapping_desk_item_id = d.id) AS intake_id,
       (SELECT json_build_object('agentName', ca.name, 'reason', x.reason, 'confidence', x.confidence, 'undoable', (x.status = 'done' AND x.inverse IS NOT NULL))
          FROM ceo_actions x LEFT JOIN agents ca ON ca.id = (SELECT agent_id FROM ceo_settings cs WHERE cs.org_id = x.org_id)
         WHERE x.id = d.ceo_action_id) AS ceo_action,
       (SELECT ca2.name FROM ceo_settings cs2 JOIN agents ca2 ON ca2.id = cs2.agent_id WHERE cs2.org_id = d.org_id) AS ceo_name,
       (SELECT json_build_object('id', ii.id, 'name', ii.name) FROM interests ii WHERE ii.project_id = d.project_id AND d.kind = 'rating') AS interest,
       (SELECT json_build_object('nudgedAt', f.last_nudge_at, 'nudgeCount', f.nudge_count)
          FROM desk_follow_ups f WHERE f.desk_item_id = d.id AND f.nudge_count > 0) AS follow_up,
       (SELECT s.until FROM desk_snoozes s WHERE s.desk_item_id = d.id AND s.user_id = $1::uuid) AS my_snoozed_until,
       (${DESK_WAITING_SQL} AND NOT ${setupPageOpenSql('$1', 'now()')}) AS attention_waiting,
       ${ORG_TIMEZONE_SQL} AS org_timezone
  FROM desk_items d
  LEFT JOIN cards c ON c.id = d.card_id
  LEFT JOIN projects p ON p.id = d.project_id
  LEFT JOIN agents a ON a.id = d.asked_by_agent_id
  LEFT JOIN users qu ON qu.id = d.asked_by_user_id
  LEFT JOIN users u ON u.id = d.answered_by
  LEFT JOIN agents aa ON aa.id = d.answered_by_agent_id`;

/**
 * SQL for "a CEO decision the owner reviews": the legacy informational item, or a desk item the CEO resolved (its
 * decision is recorded on the item itself). Table alias `d`.
 */
export const IS_CEO_DECISION_SQL = `(COALESCE(d.subkind, '') = '${CEO_DECISION_SUBKIND}' OR (d.data->'ceoDecision' IS NOT NULL AND d.status <> 'open' AND d.answered_by IS NULL))`;
/** The same rule on a row: an item still open, or resolved by a person, is not a CEO decision whatever its data says. */
export function isCeoDecisionRow(r: Row): boolean {
  return (
    r.subkind === CEO_DECISION_SUBKIND || (!!r.data?.ceoDecision && r.status !== 'open' && !r.answered_by)
  );
}
/** ...and the owner has not acknowledged or corrected it yet. Open legacy items count as unreviewed (alias `d`). */
export const UNREVIEWED_CEO_DECISION_SQL = `(${IS_CEO_DECISION_SQL} AND (d.data->>'acknowledgedAt') IS NULL AND (d.data->'correction') IS NULL AND (COALESCE(d.subkind, '') <> '${CEO_DECISION_SUBKIND}' OR d.status = 'open'))`;

/**
 * Desk items the user may see (docs/design/organizations.md section 6): the items of projects they are an active
 * member of, and the org-level items of organizations where they are Owner or Admin, plus the ones addressed to them.
 */
export const DESK_VISIBLE = `((d.project_id IN (SELECT project_id FROM project_members WHERE user_id = $1 AND status = 'active')
   OR (d.project_id IS NULL AND (d.addressee_user_id = $1
        OR EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = d.org_id AND om.user_id = $1
                     AND om.status = 'active' AND om.role IN ('owner','admin'))))) AND d.triage <> 'pending'
   AND (d.subkind IS DISTINCT FROM 'workstation_hold' OR d.addressee_user_id = $1))`;

/**
 * The item is snoozed by the person `$1` until after `nowParam` (alias `d`): hidden from that person's Desk list and counts
 * only. Never part of DESK_VISIBLE: answering, approving, sweeps and the CEO still see it.
 */
export const snoozedForUserSql = (nowParam: string) =>
  `EXISTS (SELECT 1 FROM desk_snoozes s WHERE s.desk_item_id = d.id AND s.user_id = $1 AND s.until > ${nowParam}::timestamptz)`;

/** An open item on the person `$1`'s Desk list: routed to the manager and not snoozed by them (alias `d`). */
export const deskOpenListedSql = (nowParam: string) =>
  `(d.status = 'open' AND d.routed_to = 'manager' AND NOT ${snoozedForUserSql(nowParam)})`;

/**
 * An open listed item that counts as open (`counts.open` of the Desk, and the app badge): only items Waiting on you
 * (DESK_WAITING_SQL, the one classification). A legacy CEO decision item is for review, not a decision waiting on the
 * person.
 */
export const deskOpenCountedSql = (nowParam: string) =>
  `(${deskOpenListedSql(nowParam)} AND COALESCE(d.subkind, '') <> '${CEO_DECISION_SUBKIND}' AND ${DESK_WAITING_SQL}
    AND NOT ${setupPageOpenSql('$1', `${nowParam}::timestamptz`)})`;

/**
 * Per board card, the open Desk items that wait on `userId` and hold that card. Same filter as the badge (DESK_VISIBLE
 * and deskOpenCountedSql, which includes DESK_WAITING_SQL). A non-decision item marks only the held cards that have not
 * moved on (heldCardStillHeldSql), so a merged card never keeps the marker of a question that still waits on another
 * card. One query for the whole board.
 */
export async function waitingOnYouByCard(
  db: Queryable,
  userId: string,
  cardIds: string[],
  now: Date,
): Promise<Map<string, WaitingOnYou[]>> {
  const out = new Map<string, WaitingOnYou[]>();
  if (cardIds.length === 0) return out;
  const found = await rows(
    db,
    `SELECT d.*, hc.card_id AS held_card_id
       FROM desk_items d
       CROSS JOIN LATERAL (SELECT DISTINCT x AS card_id FROM unnest(${HELD_CARDS_SQL}) x) hc
       JOIN cards hcard ON hcard.id = hc.card_id
      WHERE ${DESK_VISIBLE}
        AND ${deskOpenCountedSql('$2')}
        AND hc.card_id = ANY($3::uuid[])
        AND ${heldCardStillHeldSql('hcard')}
      ORDER BY d.pinned DESC, d.blocking DESC, cardinality(d.affected_card_ids) DESC, d.created_at ASC, d.id`,
    [userId, now, cardIds],
  );
  for (const r of found) {
    const { action, label } = holdOf(r);
    const list = out.get(r.held_card_id) ?? [];
    if (!list.some((e) => e.deskItemId === r.id)) list.push({ deskItemId: r.id, action, label });
    out.set(r.held_card_id, list);
  }
  return out;
}

/**
 * The list's scope (alias `d`; `$1` user, `$2` project or null, `$3` the tab's organization): what the person may see,
 * the project filter, and the tab's organization plus the projects of organizations where the person is only a guest.
 * Mark all as read and Restore lock their rows within the same scope.
 */
export const deskScopeSql = `${DESK_VISIBLE} AND ($2::uuid IS NULL OR d.project_id = $2)
    AND (d.org_id = $3::uuid OR d.subkind = 'workstation_hold'
         OR NOT EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = d.org_id AND om.user_id = $1 AND om.status = 'active'))`;

/** Subkinds whose Dismiss does more than close the item (a decision, an abandon, a reject), or that is decided elsewhere. */
const DISMISS_HAS_EFFECT_SUBKINDS = new Set<string>([
  'workstation_hold',
  'workstation_local_step',
  'release_failed',
  BATCH_QUESTION_SUBKIND,
  PR_TIMED_OUT_TWICE_SUBKIND,
  'manual_qa',
  'approval_step',
  CEO_PERMISSION_SUBKIND,
  'ceo_recommendation',
  TOPICS_DESK_SUBKIND,
  SIZE_EXCEPTION_SUBKIND,
  UNMAPPED_TICKET_SUBKIND,
  WORKING_BRANCH_SUBKIND,
]);

/**
 * Closing this item as dismissed does nothing but close it (no decision, no abandon, no reject): only such items get the
 * one-click Dismiss and Mark all as read. Keep in step with closeItem (commands/desk.ts): a new branch there that gives
 * `dismissed` an effect must be listed here. The same goes for hooks on DeskItemResolved{dismissed} outside closeItem:
 * registerDevopsQuestionHook (commands/devops-routing.ts) refuses the DevOps request of a question that carries
 * `data.devopsRequestId`. When in doubt, leave it out.
 */
export function dismissOnlyCloses(r: Row): boolean {
  if (r.kind === 'approval') return false;
  const sub = typeof r.subkind === 'string' ? r.subkind : '';
  if (DISMISS_HAS_EFFECT_SUBKINDS.has(sub)) return false;
  if (isPhaseDeskSubkind(sub) || JOURNEY_DESK_SUBKINDS.has(sub)) return false;
  if (sub === CEO_DECISION_SUBKIND) return false;
  const data = r.data as { ceoDecision?: unknown; devopsRequestId?: unknown } | null | undefined;
  if (data && typeof data === 'object' && (data.ceoDecision || data.devopsRequestId)) return false;
  return true;
}

/** The strings of a stored list, at most `max` of them, each cut to `len` characters. */
function stringList(v: unknown[], max: number, len: number): string[] {
  return v
    .filter((x): x is string => typeof x === 'string')
    .map((s) => s.slice(0, len))
    .slice(0, max);
}

const CI_BLOCKED_MAX = 20;
const strOf = (v: unknown, len: number): string => (typeof v === 'string' ? v.slice(0, len) : '');
const objList = (v: unknown, max: number): Array<Record<string, unknown>> =>
  (Array.isArray(v) ? v : [])
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    .slice(0, max);

/** A `ci_blocked` item's failing repositories, reduced to the fields the Desk block reads (capped). */
export function ciBlockedRepos(v: unknown): DeskCiBlockedRepo[] {
  return objList(v, CI_BLOCKED_MAX).map((r) => ({
    repoName: strOf(r.repoName, 200),
    commit: strOf(r.commit, 80),
    state: strOf(r.state, 40),
    link: strOf(r.link, 500),
    jobs: objList(r.jobs, CI_BLOCKED_MAX).map((j) => {
      const step =
        j.failingStep && typeof j.failingStep === 'object'
          ? (j.failingStep as Record<string, unknown>)
          : null;
      return {
        name: strOf(j.name, 200),
        status: strOf(j.status, 40),
        summary: strOf(j.summary, 300),
        failingStep: step ? { name: strOf(step.name, 120), command: strOf(step.command, 300) } : null,
        logTail: Array.isArray(j.logTail) ? stringList(j.logTail, CI_BLOCKED_MAX, 1000) : [],
      };
    }),
  }));
}

/**
 * May `userId` answer this item? (docs/ARCHITECTURE.md section 17.2) `orgRole` is the user's role in the item's
 * organization: org-level items are answered by its Owner and Admins, or only by their addressee when they have one.
 */
export function canAnswerItem(
  r: Row,
  userId: string,
  role: ProjectRole,
  orgRole: OrgRole | null = null,
): boolean {
  // Ratings: any active member of the project (the digest belongs to the whole project).
  if (r.kind === 'rating') return role !== null;
  // Phases: any active member of the project may act (owner decision A1).
  if (isPhaseDeskSubkind(r.subkind)) return role !== null;
  // Manual QA: the person it is addressed to, the project's owner and managers, organization Owners and Admins.
  if (r.subkind === 'manual_qa')
    return r.addressee_user_id === userId || isProjectMember(role) || isOrgManager({ orgRole });
  // An approval step: the person asked, the project owner, organization Owners and Admins.
  if (r.subkind === 'approval_step')
    return r.addressee_user_id === userId || isProjectOwner(role) || isOrgManager({ orgRole });
  // "UAT is blocked: CI fails": the project's owner and managers, organization Owners and Admins (Run CI now, fix card).
  if (r.subkind === CI_BLOCKED_SUBKIND) return canRunCiManually(role, orgRole);
  if (r.card_id) {
    return canAnswerCardDeskItem({
      userId,
      projectRole: role,
      cardOwnerUserId: r.card_owner,
      policy: r.card_policy ?? 'owner_only',
    });
  }
  if (r.project_id) return isProjectOwner(role);
  // G-Q8: a DevOps approval is answered by the workstation's user AND an Owner/Admin (two parties when different).
  if (r.kind === 'approval' && r.subkind === 'devops')
    return r.addressee_user_id === userId || isOrgManager({ orgRole });
  if (r.addressee_user_id) return r.addressee_user_id === userId;
  return isOrgManager({ orgRole });
}

export async function dedupEntriesFor(db: Queryable, ids: string[]) {
  if (ids.length === 0) return new Map<string, { id: string; scope: any; title: string; body: string }>();
  const found = await rows(
    db,
    'SELECT id, scope, title, body FROM ledger_entries WHERE id = ANY($1::uuid[])',
    [ids],
  );
  return new Map(found.map((r) => [r.id, { id: r.id, scope: r.scope, title: r.title, body: r.body }]));
}

const JOURNEY_DESK_SUBKINDS = new Set([
  'journey_gate',
  'journey_wait_escalated',
  'journey_wait_link',
  // Runner offline: the secure link was sent / could not be sent (strings only, never an email address).
  'form_offline_link',
  'form_offline_hold_expired',
]);
const JOURNEY_DATA_KEYS = [
  'waitId',
  'instanceId',
  'recordId',
  'stepId',
  'waitKind',
  'linkId',
  'requestId',
  'formId',
  'formTitle',
  'clientReference',
  'recordName',
  'attemptedAt',
  'linkSentAt',
  'linkExpiresAt',
  'journeyName',
] as const;

const TOOL_TEXT_KEYS = [
  ['toolId', 80],
  ['toolLabel', 80],
  ['toolVersion', 40],
  ['toolWhy', 300],
  ['agentName', 120],
  ['workstationName', 200],
] as const;

/** The Desk data of a `tool` item, each key checked against the response schema's type and length. */
export function toolDeskData(data: Record<string, unknown>): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      TOOL_TEXT_KEYS.filter(
        ([k, max]) => typeof data[k] === 'string' && (data[k] as string).length <= max,
      ).map(([k]) => [k, data[k]]),
    ),
    ...(Number.isInteger(data.toolSizeBytes) ? { toolSizeBytes: data.toolSizeBytes } : {}),
    ...(typeof data.onList === 'boolean' ? { onList: data.onList } : {}),
    ...(typeof data.needsPasskey === 'boolean' ? { needsPasskey: data.needsPasskey } : {}),
  };
}

/** code v7: an approval step item at the design gate carries `data.design` (the design report it is about). */
function isDesignGateData(data: unknown): data is { design: Record<string, unknown> } {
  const d = (data as { design?: unknown } | null)?.design;
  return !!d && typeof d === 'object';
}

export function toDeskDto(
  r: Row,
  userId: string,
  roles: Map<string, ProjectRole>,
  dedup: Map<string, { id: string; scope: any; title: string; body: string }>,
  orgRoles: Map<string, OrgRole> = new Map(),
): DeskItemDto {
  const role = r.project_id ? (roles.get(r.project_id) ?? null) : null;
  return {
    id: r.id,
    kind: r.kind,
    subkind: r.subkind,
    status: r.status,
    routedTo: r.routed_to,
    title: r.title,
    body: r.body,
    doing: r.doing,
    options: r.options,
    recommendation: r.recommendation,
    blocking: r.blocking,
    pinned: r.pinned,
    urgent: r.pinned,
    affectedCardIds: r.affected_card_ids,
    affectedCount: r.affected_card_ids.length,
    askedBy: {
      kind: r.asked_by_kind,
      agentId: r.asked_by_agent_id,
      agentName: r.agent_name,
      role: r.asked_by_role,
      userName: r.asked_by_user_name ?? null,
    },
    project: r.project_key ? { key: r.project_key } : null,
    card: r.card_id
      ? {
          id: r.card_id,
          ref: r.card_ref,
          title: r.card_title,
          stage: r.card_stage,
          status: r.card_status,
          projectKey: r.project_key,
        }
      : null,
    projectId: r.project_id,
    ...(r.data &&
    typeof r.data === 'object' &&
    (r.data.workstationId ||
      r.data.key ||
      r.data.askId ||
      r.subkind === 'playbook_input_needed' ||
      isDesignGateData(r.data) ||
      r.subkind === RELEASE_SIGNATURE_SUBKIND ||
      r.subkind === CI_BLOCKED_SUBKIND ||
      r.subkind === 'video_manual_post' ||
      r.kind === 'tool' ||
      r.subkind === 'ceo_recommendation' ||
      r.subkind === DESK_SUBKIND.requirementGap ||
      JOURNEY_DESK_SUBKINDS.has(r.subkind))
      ? {
          data: {
            // A requirement gap: the identity of the list in this body, sent back with Finish anyway (a changed list is refused)
            ...(r.subkind === DESK_SUBKIND.requirementGap ? { gapListKey: gapListKey(gapListOf(r)) } : {}),
            // Ada's proposal: which action it is (the Team page picks the hires), nothing of its parameters
            ...(r.subkind === 'ceo_recommendation'
              ? {
                  ...(typeof r.data.class === 'string' ? { actionClass: r.data.class.slice(0, 60) } : {}),
                  ...(typeof r.data.action === 'string' ? { action: r.data.action.slice(0, 60) } : {}),
                }
              : {}),
            // A release waiting for its signature: what the Desk needs to open the release sheet
            ...(r.subkind === RELEASE_SIGNATURE_SUBKIND
              ? {
                  ...Object.fromEntries(
                    ['releaseId', 'targetId', 'version', 'targetName', 'env', 'commit']
                      .filter((k) => typeof r.data[k] === 'string')
                      .map((k) => [k, r.data[k]]),
                  ),
                  projectKey: r.project_key,
                }
              : {}),
            // Journey items: the wait (or gate) the desk buttons act on, and the instance "Open the journey" links to.
            ...(JOURNEY_DESK_SUBKINDS.has(r.subkind)
              ? Object.fromEntries(
                  JOURNEY_DATA_KEYS.filter((k) => typeof r.data[k] === 'string').map((k) => [k, r.data[k]]),
                )
              : {}),
            ...(typeof r.data.workstationId === 'string' ? { workstationId: r.data.workstationId } : {}),
            ...(typeof r.data.key === 'string' ? { key: r.data.key } : {}),
            // code v7: the design gate's desk item carries the design report (path, commit, summary)
            ...(isDesignGateData(r.data)
              ? {
                  design: {
                    reportPath:
                      typeof r.data.design.reportPath === 'string' ? r.data.design.reportPath : null,
                    commit: typeof r.data.design.commit === 'string' ? r.data.design.commit : null,
                    summary: String(r.data.design.summary ?? ''),
                  },
                }
              : {}),
            // easy-runner-setup: the copy-paste command of a step waiting on the workstation (checked by the grammar)
            ...(r.subkind === 'workstation_local_step' &&
            typeof r.data.command === 'string' &&
            localCommandOk(r.data.command)
              ? {
                  command: r.data.command,
                  ...(typeof r.data.stepKind === 'string' ? { stepKind: r.data.stepKind } : {}),
                  // gate-fixes-5 (R7): the held item's local deny command (same grammar check) and the workstation
                  ...(typeof r.data.denyCommand === 'string' && localCommandOk(r.data.denyCommand)
                    ? { denyCommand: r.data.denyCommand }
                    : {}),
                  ...(typeof r.data.workstationName === 'string'
                    ? { workstationName: r.data.workstationName.slice(0, 200) }
                    : {}),
                }
              : {}),
            // UAT 1.10.0 finding 3: a DevOps request waiting for a workstation switch (and the local Install command)
            ...(r.subkind === 'devops' && typeof r.data.devopsSwitch === 'string'
              ? {
                  devopsSwitch: r.data.devopsSwitch,
                  ...(typeof r.data.switchLabel === 'string' ? { switchLabel: r.data.switchLabel } : {}),
                  ...(typeof r.data.workstationName === 'string'
                    ? { workstationName: r.data.workstationName }
                    : {}),
                  // gate-fixes-3 (d): the data the "Allow once / Always allow" buttons need (the Desk showed only Approve)
                  ...(typeof r.data.requestId === 'string' ? { requestId: r.data.requestId } : {}),
                  // REVIEW S-1: never a cut command next to "Allow once" (it approves the whole stored one): a longer one
                  // is left out, and the item keeps the plain Approve and the full text in its body
                  ...(typeof r.data.exactCommand === 'string' && r.data.exactCommand.length <= 8000
                    ? { exactCommand: r.data.exactCommand }
                    : {}),
                  ...(typeof r.data.allowOnce === 'boolean' ? { allowOnce: r.data.allowOnce } : {}),
                  ...(typeof r.data.allowAlways === 'boolean' ? { allowAlways: r.data.allowAlways } : {}),
                  ...(typeof r.data.alwaysPath === 'string'
                    ? { alwaysPath: r.data.alwaysPath.slice(0, 4000) }
                    : {}),
                  ...(typeof r.data.command === 'string' && localCommandOk(r.data.command)
                    ? { command: r.data.command, stepKind: 'devops.install' }
                    : {}),
                }
              : {}),
            // a grouped workstation hold: every step its one yes runs, the steps that ran without one, and the DevOps
            // requests waiting in it (the item offers Cancel for each)
            ...(r.subkind === 'workstation_hold'
              ? {
                  ...(Array.isArray(r.data.actions) ? { actions: stringList(r.data.actions, 50, 300) } : {}),
                  ...(Array.isArray(r.data.ranWithout)
                    ? { ranWithout: stringList(r.data.ranWithout, 20, 300) }
                    : {}),
                  ...(Array.isArray(r.data.devopsRequestIds)
                    ? {
                        devopsRequestIds: (r.data.devopsRequestIds as unknown[])
                          .filter((x): x is string => typeof x === 'string')
                          .slice(0, 50),
                      }
                    : {}),
                }
              : {}),
            // "<Env> is blocked: CI fails in …": the project and environment the actions read, and each failing
            // repository as the block shows it (never the internal repository or run ids)
            ...(r.subkind === CI_BLOCKED_SUBKIND
              ? {
                  ...(typeof r.data.projectId === 'string' ? { projectId: r.data.projectId } : {}),
                  ...(typeof r.data.env === 'string' ? { env: r.data.env } : {}),
                  repos: ciBlockedRepos(r.data.repos),
                }
              : {}),
            // A refused Reels copy: the two links the owner posts it by hand with
            ...(r.subkind === 'video_manual_post'
              ? {
                  ...(typeof r.data.downloadPath === 'string' && r.data.downloadPath.startsWith('/api/')
                    ? { downloadPath: r.data.downloadPath }
                    : {}),
                  ...(typeof r.data.postPath === 'string' && /^\/(?!\/)/.test(r.data.postPath)
                    ? { postPath: r.data.postPath }
                    : {}),
                }
              : {}),
            ...(r.subkind === 'playbook_input_needed' && typeof r.data.threadId === 'string'
              ? { threadId: r.data.threadId }
              : {}),
            // A tool install (board w-05): what is asked, whether it is on the trusted list and whether it needs the
            // passkey. Never the request id, a URL, a checksum or a path.
            ...(r.kind === 'tool' ? toolDeskData(r.data) : {}),
            // "Authorize this execution" (docs/design/ceo-front-door.md section 14.1)
            ...(r.subkind === 'ceo_permission'
              ? Object.fromEntries(
                  (['askId', 'turnId', 'tool', 'input', 'reason', 'expiresAt'] as const)
                    .filter((k) => typeof r.data[k] === 'string')
                    .map((k) => [k, r.data[k]]),
                )
              : {}),
          },
        }
      : {}),
    ...(r.interest ? { interest: r.interest } : {}),
    ...(r.follow_up || r.my_snoozed_until
      ? {
          followUp: {
            nudgedAt: r.follow_up?.nudgedAt ?? null,
            nudgeCount: r.follow_up?.nudgeCount ?? 0,
            snoozedUntil: iso(r.my_snoozed_until) ?? null,
          },
        }
      : {}),
    dedupEntries: (r.dedup_ledger_ids as string[]).flatMap((id) => {
      const e = dedup.get(id);
      return e ? [e] : [];
    }),
    answer: r.answer,
    answerOption: r.answer_option,
    answeredAt: iso(r.answered_at),
    answeredByName: r.answered_by_name,
    answeredByUserId: r.answered_by ?? null,
    answeredByAvatar: r.answered_by ? userAvatarOf(r) : null,
    answeredByAgentId: r.answered_by_agent_id ?? null,
    answeredByAgentName: r.answered_by_agent_name ?? null,
    answeredByAgentRole: r.answered_by_agent_role ?? null,
    escalationTrail: r.escalation_trail ?? [],
    hint:
      r.status === 'open' && r.subkind === 'large_merge' && r.project_merge_large_ok
        ? "The project setting 'Merge large changes without my approval' is now on, so this merge would no longer need your approval. You can still approve it here."
        : null,
    intakeId: r.intake_id ?? null,
    decisionPolicy: r.card_policy ?? null,
    baNote: r.ba_note ?? null,
    baNoteAt: iso(r.ba_note_at),
    triage: r.triage,
    supersededBy: r.superseded_by ?? null,
    ...((r.repeat_count ?? 1) > 1 ? { repeatCount: r.repeat_count as number } : {}),
    chatThreadId: r.chat_thread_id ?? null,
    floor: r.subkind === 'floor_report' ? (r.data ?? null) : null,
    budgetProject:
      typeof r.subkind === 'string' && r.subkind.startsWith('budget_') && r.data?.projectId
        ? {
            projectId: r.data.projectId,
            projectKey: r.data.projectKey ?? '',
            ...(r.data.interestId ? { interestId: r.data.interestId } : {}),
          }
        : null,
    ...(r.ceo_action || r.ceo_recommendation
      ? {
          ceo: {
            actionId: r.ceo_action_id ?? null,
            agentName: r.ceo_action?.agentName ?? r.ceo_name ?? null,
            reason: r.ceo_action?.reason ?? r.ceo_recommendation?.reason ?? null,
            confidence: r.ceo_action?.confidence ?? r.ceo_recommendation?.confidence ?? null,
            undoable: r.ceo_action?.undoable === true,
            recommendation: r.ceo_recommendation
              ? {
                  actionId: r.ceo_recommendation.actionId,
                  option: r.ceo_recommendation.option ?? null,
                  text: r.ceo_recommendation.text ?? null,
                  reason: r.ceo_recommendation.reason,
                  confidence: r.ceo_recommendation.confidence,
                  choice: recommendedChoiceOf(r.subkind, r.ceo_recommendation),
                }
              : null,
          },
        }
      : {}),
    ...(r.data?.ceoDecision && isCeoDecisionRow(r)
      ? {
          ceoDecision: {
            question: r.data.ceoDecision.question ?? '',
            decision: r.data.ceoDecision.decision ?? '',
            reason: r.data.ceoDecision.reason ?? '',
            confidence: r.data.ceoDecision.confidence ?? null,
            ceoName: r.data.ceoDecision.ceoName ?? null,
            class: r.data.ceoDecision.class ?? null,
            source: r.data.ceoDecision.source === 'chain' ? ('chain' as const) : ('act' as const),
            questionItemId: r.data.ceoDecision.questionItemId ?? null,
            reviewed: !!(r.data.acknowledgedAt || r.data.correction),
            correction: r.data.correction
              ? {
                  text: r.data.correction.text ?? '',
                  at: r.data.correction.at ?? iso(r.updated_at),
                  applied: r.data.correction.applied ?? null,
                  compensation: r.data.correction.compensation ?? null,
                  review: (r.data.correction.review ?? 'pending') as
                    | 'pending'
                    | 'analysed'
                    | 'lesson'
                    | 'done',
                  analysis: r.data.correction.analysis ?? null,
                  lesson: r.data.correction.lesson ?? null,
                  consequences: r.data.correction.consequences ?? null,
                  ...(r.data.correction.proposedCards
                    ? { proposedCards: r.data.correction.proposedCards }
                    : {}),
                  noFixReason: r.data.correction.noFixReason ?? null,
                  ceoReply: r.data.correction.ceoReply ?? null,
                  final: r.data.correction.final ?? null,
                }
              : null,
            acknowledgedAt: r.data.acknowledgedAt ?? null,
          },
        }
      : {}),
    ...(r.subkind === 'ceo_report' && r.data?.ceo
      ? {
          ceoReport: {
            actions: r.data.ceo.actions ?? [],
            ...(r.data.ceo.repeats ? { repeats: r.data.ceo.repeats } : {}),
            ...(r.data.ceo.orderTurns ? { orderTurns: r.data.ceo.orderTurns } : {}),
            ...(r.data.ceo.decidedForYou ? { decidedForYou: r.data.ceo.decidedForYou } : {}),
            ...(r.data.ceo.handledByTeam ? { handledByTeam: r.data.ceo.handledByTeam } : {}),
            ...(r.data.ceo.operator ? { operator: r.data.ceo.operator } : {}),
            ...(r.data.ceo.consultations ? { consultations: r.data.ceo.consultations } : {}),
            scores: r.data.ceo.scores ?? [],
            fallback: r.data.fallback === true,
          },
        }
      : {}),
    canAnswer: r.status === 'open' && canAnswerItem(r, userId, role, orgRoles.get(r.org_id) ?? null),
    ...attentionOf(r),
    ...levelOf(r),
    ...readFlagsOf(r, () => canAnswerItem(r, userId, role, orgRoles.get(r.org_id) ?? null)),
    createdAt: iso(r.created_at) as string,
  };
}

/**
 * The item's decision level, why, and the sentence the Desk shows (GWP-261). Worked out from the database row on every
 * read, never stored and never taken from a request. A row that cannot be read is passkey.
 */
export function levelOf(r: Row): { level: DeskLevel; levelReason: DeskLevelReason; levelText: string } {
  try {
    return deskLevelFields({
      kind: r.kind,
      subkind: r.subkind ?? null,
      data: r.data ?? null,
      dismissOnlyCloses: dismissOnlyCloses(r),
    });
  } catch {
    return { level: 'passkey', levelReason: 'unreadable', levelText: DESK_LEVEL_TEXT.unreadable };
  }
}

/** The item's attention fields (DESK_WAITING_SQL, selected as `attention_waiting`). */
export function attentionOf(
  r: Row,
  now: Date = new Date(),
): Pick<DeskItemDto, 'attention' | 'holds' | 'releasedNote' | 'attentionTrail'> {
  const waiting = r.attention_waiting === true;
  const trail = Array.isArray(r.attention_trail) ? (r.attention_trail as Array<Record<string, unknown>>) : [];
  return {
    attention: waiting ? 'waiting' : 'fyi',
    holds: waiting ? holdOf(r) : null,
    releasedNote: r.released ? releaseNote(r.released as DeskRelease, r.org_timezone, now) : null,
    attentionTrail: trail.map((t) => ({
      at: iso(t.at as string) ?? String(t.at),
      kind: t.kind as 'released' | 'closed' | 'waiting_again',
      note: String(t.note ?? ''),
    })),
  };
}

/** Whether Dismiss / Mark all as read may close the item, and whether Restore may put it back (set only when true). */
function readFlagsOf(r: Row, mayAct: () => boolean): Pick<DeskItemDto, 'markReadable' | 'restorable'> {
  if (r.status === 'open')
    return r.attention_waiting !== true && dismissOnlyCloses(r) && mayAct() ? { markReadable: true } : {};
  if (r.status === 'dismissed' && r.read_dismissed_at) return mayAct() ? { restorable: true } : {};
  return {};
}

const withDigest = (dto: DeskItemDto, digests: Map<string, DigestItemDto[]>): DeskItemDto =>
  dto.kind === 'rating' ? { ...dto, digestItems: digests.get(dto.id) ?? [] } : dto;

/** Phase items carry the live data of their phase (members, follow-ups, reports). */
async function withPhase(db: Queryable, dto: DeskItemDto, r: Row): Promise<DeskItemDto> {
  return isPhaseDeskSubkind(r.subkind) ? { ...dto, phase: await phaseDeskBlock(db, r) } : dto;
}

/** A Ship release item carries the live proposal (facts and rules read now). */
async function withRelease(db: Queryable, dto: DeskItemDto, r: Row): Promise<DeskItemDto> {
  return r.subkind === 'ship_release' ? { ...dto, release: await releaseViewFor(db, r) } : dto;
}

/** A merge, an approval step or a release that is approved with a passkey says so, with the version it would sign. */
async function withPasskey(db: Queryable, dto: DeskItemDto, r: Row): Promise<DeskItemDto> {
  const passkeyApproval = await passkeyApprovalOf(db, r);
  return passkeyApproval ? { ...dto, passkeyApproval } : dto;
}

async function orgRolesOf(db: Queryable, userId: string): Promise<Map<string, OrgRole>> {
  const list = await rows<{ org_id: string; role: OrgRole }>(
    db,
    `SELECT org_id, role FROM org_members WHERE user_id=$1 AND status='active'`,
    [userId],
  );
  return new Map(list.map((r) => [r.org_id, r.role]));
}

async function rolesOf(db: Queryable, userId: string): Promise<Map<string, ProjectRole>> {
  const list = await rows<{ project_id: string; role: 'owner' | 'manager' }>(
    db,
    `SELECT project_id, role FROM project_members WHERE user_id=$1 AND status='active'`,
    [userId],
  );
  return new Map(list.map((r) => [r.project_id, r.role]));
}

/**
 * `GET /api/desk`. Open items are ordered Waiting on you first, then pinned DESC, blocking DESC, affected-card count DESC, age ASC; closed
 * items (answered, dismissed, superseded) follow, newest first.
 */
export async function listDesk(
  db: Queryable,
  userId: string,
  orgId: string | null,
  opts: {
    projectId?: string | undefined;
    status: 'open' | 'closed' | 'all';
    /** Only the items the user has snoozed (the Snoozed view), soonest back first. */
    snoozed?: boolean | undefined;
    now?: Date | undefined;
    /** The public API's keyset page of the closed items: only those after this one (updated_at as stored, id), at most `closedLimit`. */
    closedAfter?: { at: string; id: string } | undefined;
    closedLimit?: number | undefined;
  },
  holds?: { runners: RunnerRegistry; now: Date },
): Promise<DeskListResponse> {
  const params = [userId, opts.projectId ?? null, orgId];
  const closedPaged = opts.closedAfter !== undefined || opts.closedLimit !== undefined;
  const closedParams = closedPaged
    ? [...params, opts.closedAfter?.at ?? null, opts.closedAfter?.id ?? null, opts.closedLimit ?? 100]
    : params;
  const closedPage = closedPaged
    ? `AND ($4::timestamptz IS NULL OR d.updated_at < $4::timestamptz OR (d.updated_at = $4::timestamptz AND d.id > $5::uuid))`
    : '';
  // Postgres rejects a parameter no statement uses, so each query gets only the ones it names.
  const openParams = [...params, opts.now ?? new Date()];
  const snoozedParams = [...openParams, [...SNOOZE_REFUSED_SUBKINDS]];
  // The tab's organization, plus the projects of organizations where the user is only a guest.
  const scope = deskScopeSql;
  // Items the user snoozed: manager-routed open items that may be snoozed at all.
  const snoozedWhere = `${scope} AND d.status = 'open' AND d.routed_to = 'manager'
    AND COALESCE(d.subkind, '') <> ALL($5::text[]) AND ${snoozedForUserSql('$4')}`;
  const open =
    opts.snoozed || opts.status === 'closed'
      ? opts.snoozed
        ? await rows(db, `${SELECT} WHERE ${snoozedWhere} ORDER BY my_snoozed_until ASC, d.id`, snoozedParams)
        : []
      : await rows(
          db,
          // Next to the open items: what the CEO decided on a question or stop-loss (resolved, the decision on the item) until the owner reviews it.
          `${SELECT} WHERE ${scope} AND (${deskOpenListedSql('$4')}
              OR (d.status <> 'open' AND d.subkind IS DISTINCT FROM '${CEO_DECISION_SUBKIND}' AND ${UNREVIEWED_CEO_DECISION_SQL}))
            ORDER BY attention_waiting DESC, d.pinned DESC, d.blocking DESC, cardinality(d.affected_card_ids) DESC, d.created_at ASC, d.id`,
          openParams,
        );
  const closed =
    opts.snoozed || opts.status === 'open'
      ? []
      : await rows(
          db,
          `${SELECT} WHERE ${scope} AND d.status <> 'open' AND NOT (d.subkind IS DISTINCT FROM '${CEO_DECISION_SUBKIND}' AND ${UNREVIEWED_CEO_DECISION_SQL}) ${closedPage} ORDER BY d.updated_at DESC, d.id LIMIT ${closedPaged ? '$6::int' : '100'}`,
          closedParams,
        );
  const all = [...open, ...closed];
  const dedup = await dedupEntriesFor(db, [...new Set(all.flatMap((r) => r.dedup_ledger_ids as string[]))]);
  const roles = await rolesOf(db, userId);
  const orgRoles = await orgRolesOf(db, userId);
  const digests = await digestItemsForDesk(
    db,
    all.filter((r) => r.kind === 'rating').map((r) => r.id),
  );
  const items: DeskItemDto[] = [];
  for (const r of all)
    items.push(
      withDecision(
        await withPasskey(
          db,
          await withRelease(
            db,
            await withPhase(db, withDigest(toDeskDto(r, userId, roles, dedup, orgRoles), digests), r),
            r,
          ),
          r,
        ),
        r,
      ),
    );
  if (holds) await attachHolds(db, holds.runners, userId, items);
  await attachCiFixCards(db, items);
  await attachSetupJobs(db, items);
  if (opts.snoozed)
    return { items, counts: { open: 0, blocking: 0, urgent: 0, snoozed: items.length, waiting: 0, fyi: 0 } };
  const snoozedCount =
    opts.status === 'closed'
      ? undefined
      : Number(
          (
            await rows(db, `SELECT count(*)::int AS n FROM desk_items d WHERE ${snoozedWhere}`, snoozedParams)
          )[0]?.n ?? 0,
        );
  const openItems = items.filter((i) => i.status === 'open');
  // CEO decisions are for review, not decisions waiting on the user: they are not part of the open count
  // (the open count is deskOpenCountedSql, which the app badge uses too).
  const decisions = items.filter((i) => i.ceoDecision && !i.ceoDecision.reviewed).length;
  // Only items Waiting on you count as open (the same rule as deskOpenCountedSql and the badge).
  const counted = openItems.filter((i) => i.subkind !== CEO_DECISION_SUBKIND);
  const waiting = counted.filter((i) => i.attention === 'waiting').length;
  return {
    items,
    counts: {
      open: waiting,
      waiting,
      fyi: counted.length - waiting,
      ...(decisions > 0 ? { ceoDecisions: decisions } : {}),
      blocking: openItems.filter((i) => i.blocking).length,
      urgent: openItems.filter((i) => i.urgent).length,
      ...(holds ? { workstationHolds: await openHoldCount(db, userId, holds.now) } : {}),
      ...(snoozedCount ? { snoozed: snoozedCount } : {}),
    },
  };
}

const HISTORY_BATCHES = 5;

/** The list's columns plus `answered_at` as microsecond UTC text: the history cursor must not round it. */
const HISTORY_SELECT = SELECT.replace(
  'SELECT d.*,',
  `SELECT d.*, to_char(d.answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS answered_at_us,`,
);

/** The keyset cursor of the history: the last scanned row's decision time and id. */
export function encodeHistoryCursor(at: Date | string, id: string): string {
  // A string is kept as it is: the microsecond text of `answered_at`, which a Date would round to milliseconds.
  return Buffer.from(`${typeof at === 'string' ? at : at.toISOString()}|${id}`, 'utf8').toString('base64url');
}

export function decodeHistoryCursor(cursor: string | undefined): { at: string; id: string } | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (!at || !id || Number.isNaN(Date.parse(at)) || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return { at, id };
}

/** What a closed item's decision was, in the history's terms. */
export function decisionOf(r: Row): DeskDecision {
  if (r.status === 'dismissed') return 'dismissed';
  const option = typeof r.answer_option === 'string' ? r.answer_option : null;
  if (
    r.kind !== 'question' &&
    r.kind !== 'escalation' &&
    (option === 'approved' || option === 'rejected' || option === 'acknowledged')
  )
    return option;
  return 'answered';
}

function historyAnswerOf(r: Row): string | null {
  const options = Array.isArray(r.options) ? (r.options as { id: string; label: string }[]) : [];
  const picked = options.find((o) => o.id === r.answer_option)?.label;
  const text = picked ?? (typeof r.answer === 'string' && r.answer.trim() ? r.answer : null);
  return text ? text.slice(0, 500) : null;
}

/**
 * Who made the decision: the person (with their picture), the agent (Ada or another agent), or, for a workstation hold
 * closed with a device, the computer's owner it was addressed to; otherwise the system.
 */
function decidedByOf(r: Row, addressees: Map<string, Row>): DeskHistoryEntry['decidedBy'] {
  if (r.answered_by)
    return {
      kind: 'user',
      name: r.answered_by_name ?? null,
      userId: r.answered_by,
      agentId: null,
      avatar: userAvatarOf(r),
    };
  if (r.answered_by_agent_id)
    return {
      kind: 'agent',
      name: r.answered_by_agent_name ?? null,
      userId: null,
      agentId: r.answered_by_agent_id,
      avatar: null,
    };
  const addressee = r.decided_device && r.addressee_user_id ? addressees.get(r.addressee_user_id) : undefined;
  if (addressee)
    return {
      kind: 'user',
      name: addressee.display_name ?? null,
      userId: addressee.id,
      agentId: null,
      avatar: userAvatarOf(addressee),
    };
  return { kind: 'system', name: null, userId: null, agentId: null, avatar: null };
}

/**
 * `GET /api/desk/history`: the closed items the user could act on (the list's scope and `canAnswerItem`), newest
 * decision first, a page at a time. Rows the user may not act on are skipped; the cursor is the last row scanned, so a
 * skipped row is never read twice. Reads stored rows only.
 */
export async function listDeskHistory(
  db: Queryable,
  userId: string,
  orgId: string | null,
  opts: { cursor?: string | undefined; limit: number; projectId?: string | undefined },
): Promise<DeskHistoryResponse> {
  const roles = await rolesOf(db, userId);
  const orgRoles = await orgRolesOf(db, userId);
  let cursor = decodeHistoryCursor(opts.cursor);
  const kept: Row[] = [];
  let more = true;
  for (let batch = 0; batch < HISTORY_BATCHES && kept.length < opts.limit && more; batch++) {
    const found = await rows(
      db,
      `${HISTORY_SELECT} WHERE ${deskScopeSql} AND d.status IN ('answered','dismissed') AND d.answered_at IS NOT NULL
          AND d.subkind IS DISTINCT FROM '${CEO_DECISION_SUBKIND}'
          AND ($4::timestamptz IS NULL OR (d.answered_at, d.id) < ($4::timestamptz, $5::uuid))
        ORDER BY d.answered_at DESC, d.id DESC LIMIT $6`,
      [userId, opts.projectId ?? null, orgId, cursor?.at ?? null, cursor?.id ?? null, opts.limit + 1],
    );
    more = found.length > opts.limit;
    for (const r of found.slice(0, opts.limit)) {
      cursor = { at: r.answered_at_us as string, id: r.id };
      const role = r.project_id ? (roles.get(r.project_id) ?? null) : null;
      if (canAnswerItem(r, userId, role, orgRoles.get(r.org_id) ?? null)) kept.push(r);
      if (kept.length >= opts.limit) {
        more = more || found.indexOf(r) < found.length - 1;
        break;
      }
    }
  }
  const addresseeIds = [
    ...new Set(
      kept
        .filter((r) => !r.answered_by && r.decided_device && r.addressee_user_id)
        .map((r) => r.addressee_user_id),
    ),
  ];
  const addressees = new Map(
    (addresseeIds.length
      ? await rows(
          db,
          `SELECT id, display_name, avatar_kind, avatar_seed, avatar_style, avatar_image_id FROM users WHERE id = ANY($1::uuid[])`,
          [addresseeIds],
        )
      : []
    ).map((u) => [u.id as string, u]),
  );
  // Decided on the owner's word: the words and the message they came from (GWP-606).
  const viaAda = new Map(
    (kept.length
      ? await rows(
          db,
          `SELECT desk_item_id, words, thread_id, message_id FROM owner_word_decisions
            WHERE desk_item_id = ANY($1::uuid[]) AND outcome='decided'`,
          [kept.map((r) => r.id)],
        )
      : []
    ).map((d) => [
      d.desk_item_id as string,
      { words: d.words as string, threadId: d.thread_id as string, messageId: d.message_id as string },
    ]),
  );
  // Decided by the owner from their watch: the delivered watch answer, its prompt and the watch.
  const viaWatch = new Map(
    (kept.length
      ? await rows(
          db,
          `SELECT DISTINCT ON (p.desk_item_id) p.desk_item_id, p.words, p.answer_label, p.prompt_id, k.label
             FROM desk_pending_answers p
             JOIN watch_prompts w ON w.id = p.prompt_id
             JOIN device_keys k ON k.id = p.device_key_id
            WHERE p.desk_item_id = ANY($1::uuid[]) AND p.state='delivered' AND p.device_key_id IS NOT NULL
            ORDER BY p.desk_item_id, p.created_at DESC`,
          [kept.map((r) => r.id)],
        )
      : []
    ).map((d) => [
      d.desk_item_id as string,
      {
        words: (d.words as string | null) ?? `[tapped] ${d.answer_label as string}`,
        promptId: d.prompt_id as string,
        deviceLabel: d.label as string,
      },
    ]),
  );
  const entries: DeskHistoryEntry[] = kept.map((r) => ({
    id: r.id,
    kind: r.kind,
    subkind: r.subkind,
    title: r.title,
    askedBy: {
      kind: r.asked_by_kind,
      agentId: r.asked_by_agent_id,
      agentName: r.agent_name ?? null,
      role: r.asked_by_role ?? null,
      userName: r.asked_by_user_name ?? null,
    },
    project: r.project_key ? { key: r.project_key } : null,
    card: r.card_id ? { ref: r.card_ref, title: r.card_title } : null,
    decision: decisionOf(r),
    answer: historyAnswerOf(r),
    decidedBy: decidedByOf(r, addressees),
    decidedAt: iso(r.answered_at) as string,
    device: r.decided_device ?? null,
    restorable: r.status === 'dismissed' && !!r.read_dismissed_at,
    viaAda: viaAda.get(r.id) ?? null,
    viaWatch: viaWatch.get(r.id) ?? null,
  }));
  return { entries, nextCursor: more && cursor ? encodeHistoryCursor(cursor.at, cursor.id) : null };
}

/**
 * A24: the live state of the hold behind each `workstation_hold` item, and of the hold an open `tool` item waits on (for
 * the computer's owner: the tool item shows how to approve it on the computer).
 */
async function attachHolds(
  db: Queryable,
  runners: RunnerRegistry,
  userId: string,
  items: DeskItemDto[],
): Promise<void> {
  const ids = items.filter((i) => i.subkind === 'workstation_hold').map((i) => i.id);
  const holds = await holdDtosByDeskItem(db, runners, ids);
  for (const i of items) if (holds.has(i.id)) i.hold = holds.get(i.id) ?? null;
  const openTools = items.filter((i) => i.kind === 'tool' && i.status === 'open');
  if (!openTools.length) return;
  // the request and the computer are not on the Desk data (ids only the server needs): read from the item row
  const raw = await rows<{ id: string; workstation_id: string | null; request_id: string | null }>(
    db,
    `SELECT id, data->>'workstationId' AS workstation_id, data->>'requestId' AS request_id
       FROM desk_items WHERE id = ANY($1::uuid[])`,
    [openTools.map((i) => i.id)],
  );
  const byId = new Map(openTools.map((i) => [i.id, i]));
  const tools = raw.flatMap((x) => {
    const item = byId.get(x.id);
    return item && x.workstation_id && x.request_id
      ? [{ item, workstationId: x.workstation_id, requestId: x.request_id }]
      : [];
  });
  if (!tools.length) return;
  const toolHolds = await toolHoldDtosByRequest(db, runners, userId, tools);
  for (const t of tools) {
    const h = toolHolds.get(t.requestId);
    if (h && h.workstationId === t.workstationId) t.item.hold = h;
  }
}

/**
 * An open "<Env> is blocked: CI fails" item recommends the open fix cards of the environment's failing streak (live: a
 * card that is done or cancelled is no longer recommended). Items without one are left as they are.
 */
export async function attachCiFixCards(db: Queryable, items: DeskItemDto[]): Promise<void> {
  const blocked = items.filter(
    (i) =>
      i.subkind === CI_BLOCKED_SUBKIND &&
      i.status === 'open' &&
      typeof i.data?.projectId === 'string' &&
      typeof i.data?.env === 'string',
  );
  if (!blocked.length) return;
  const list = await rows(
    db,
    `SELECT s.project_id, s.env, c.ref, c.title, c.status
       FROM ci_streaks s JOIN ci_fix_cards f ON f.streak_id = s.streak_id JOIN cards c ON c.id = f.card_id
      WHERE s.closed_at IS NULL AND c.status NOT IN ('done','cancelled')
        AND (s.project_id::text, s.env) IN (SELECT * FROM unnest($1::text[], $2::text[]))
      ORDER BY f.created_at, c.ref`,
    [blocked.map((i) => i.data?.projectId), blocked.map((i) => i.data?.env)],
  );
  for (const i of blocked) {
    const cards = list
      .filter((c) => String(c.project_id) === i.data?.projectId && c.env === i.data?.env)
      .slice(0, 10)
      .map((c) => ({ ref: String(c.ref), title: String(c.title ?? ''), status: String(c.status) }));
    if (cards.length && i.data) i.data.fixCards = cards;
  }
}

export async function getDeskDto(
  db: Queryable,
  userId: string,
  id: string,
  runners?: RunnerRegistry,
): Promise<DeskItemDto | undefined> {
  const r = (await rows(db, `${SELECT} WHERE d.id = $2 AND ${DESK_VISIBLE}`, [userId, id]))[0];
  if (!r) return undefined;
  const dedup = await dedupEntriesFor(db, r.dedup_ledger_ids);
  const digests = await digestItemsForDesk(db, r.kind === 'rating' ? [r.id] : []);
  const dto = await withPasskey(
    db,
    await withRelease(
      db,
      await withPhase(
        db,
        withDigest(
          toDeskDto(r, userId, await rolesOf(db, userId), dedup, await orgRolesOf(db, userId)),
          digests,
        ),
        r,
      ),
      r,
    ),
    r,
  );
  if (runners) await attachHolds(db, runners, userId, [dto]);
  await attachCiFixCards(db, [dto]);
  await attachSetupJobs(db, [dto]);
  return withDecision(dto, r);
}

/** "Back to the setup": the open items a running project setup waits on get that setup's job. */
async function attachSetupJobs(db: Queryable, items: DeskItemDto[]): Promise<void> {
  const open = items.filter((i) => i.status === 'open').map((i) => i.id);
  const jobs = await setupJobOfItems(db, open);
  for (const i of items) {
    const job = jobs.get(i.id);
    if (job) i.setupJobId = job;
  }
}

/** Raw row (with card columns) for command-side authorization. */
export async function loadDeskRow(db: Queryable, userId: string, id: string): Promise<Row | undefined> {
  return (await rows(db, `${SELECT} WHERE d.id = $2 AND ${DESK_VISIBLE}`, [userId, id]))[0];
}
