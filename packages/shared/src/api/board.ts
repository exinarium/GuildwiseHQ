import { z } from 'zod';
import { DependencyWaitSchema } from '../cards/dependency-wait.ts';
import { CardStatus, CardType, RiskTier } from '../cards/types.ts';
import { Seniority } from '../roles/schema.ts';
import { IsoTime } from './common.ts';
import { DeskHoldAction } from './desk.ts';
import { MergeCheckBriefSchema } from './merge-check.ts';

/** A queued card a reservation keeps for one agent who cannot start it now: who, why, and until when at the latest. */
export const HeldForSchema = z.object({
  agentId: z.uuid(),
  name: z.string(),
  /** affinity: the card is kept for the agent who worked it; group: the group's cards go to one builder in order. */
  hold: z.enum(['affinity', 'group']),
  /** busy: on another card; offline: its computer is not connected; unavailable: online and free but cannot start it (detail says why). */
  state: z.enum(['busy', 'offline', 'unavailable']),
  /** The card it works on (busy, same project only; null otherwise). */
  workingOn: z.object({ id: z.uuid(), ref: z.string() }).nullable(),
  /** The latest time the card waits for this agent: the end of the affinity or reservation, or the offline grace. */
  until: IsoTime,
  /** unavailable only: why the agent cannot start it (plain text). */
  detail: z.string().optional(),
});
export type HeldFor = z.infer<typeof HeldForSchema>;

/** "Waits for Jean, who works on GWP-832, until 14:30 at the latest." (`until`: the time already formatted for the reader). */
export function heldForText(
  h: Pick<HeldFor, 'name' | 'state' | 'workingOn' | 'detail'>,
  until: string,
): string {
  const who =
    h.state === 'busy'
      ? `, who works on ${h.workingOn ? h.workingOn.ref : 'another card'},`
      : h.state === 'offline'
        ? ', who is offline,'
        : '';
  const why = h.state === 'unavailable' && h.detail ? ` ${h.name} cannot start it now: ${h.detail}` : '';
  return `Waits for ${h.name}${who} until ${until} at the latest.${why}`;
}

/**
 * Could any agent ever take this card's current stage? `blocked`: nobody hired could (hire one); `waiting`: agents
 * exist but are offline, busy or their workstation lacks what the card needs. `ok: true` carries nothing else.
 */
export const WorkabilitySchema = z.object({
  ok: z.boolean(),
  level: z.enum(['blocked', 'waiting']).optional(),
  reason: z.string().optional(),
  /** Refs of the unlanded cards an order holds this card for (a `blocked` verdict; it moves on its own when they land). */
  waitsFor: z.array(z.string()).optional(),
  /** On which dependencies the card waits, what it awaits from each and since when (a dependency hold only). */
  dependencyWait: DependencyWaitSchema.optional(),
  /** The card waits for a free test environment on its workstation (the limit is reached). */
  envWait: z
    .object({
      since: IsoTime,
      workstation: z.string(),
      live: z.number().int(),
      limit: z.number().int(),
      holders: z.array(z.string()),
    })
    .optional(),
  /** What to hire to fix a `blocked` card: the HR board's Hire form is prefilled with it. */
  hire: z.object({ roleKey: z.string(), seniority: Seniority.optional() }).optional(),
  /** Set when the cause is a project setting (a working branch the runner rejected): the tab to open in project settings. */
  settings: z.enum(['repositories']).optional(),
  /** The card is kept for one agent who cannot start it now (a card affinity or group reservation); nobody else may take it. */
  heldFor: HeldForSchema.optional(),
  /** Nobody on the project has the role the step needs (no own role, fallback or stand-in): the notice offers Hire. */
  nobody: z.literal(true).optional(),
});
export type Workability = z.infer<typeof WorkabilitySchema>;

/** The board's and the card page's words for a step nobody on the project can take ("Waits for an architect: ..."). */
export const workabilityNobodyText = (roleName: string): string =>
  `Waits for ${/^[aeiou]/i.test(roleName) ? 'an' : 'a'} ${roleName}: nobody on this team does that`;

/**
 * The shared wait shape: why a queued item waits (`shift_limit`: the workstation that would work it is at its shift
 * limit) and since when. Used for a card's queued BA task and for a question routed to an agent.
 */
export const BaWaitSchema = z.object({ reason: z.literal('shift_limit'), since: IsoTime });
export type BaWait = z.infer<typeof BaWaitSchema>;

/** The phrase of a wait for a free shift: the same on the board, the card page, the DevOps panel and `aom question --wait`. */
export const FREE_SHIFT_WAIT = 'waits for a free shift';
/** "waits for a free shift since 14:05" (`clock`: the time already formatted for the reader). */
export const freeShiftWaitSince = (clock: string): string => `${FREE_SHIFT_WAIT} since ${clock}`;
/** Why a question routed to an agent waits (the board's Blocked notice detail). */
export const FREE_SHIFT_WAIT_QUESTION_DETAIL =
  'The question is with an agent whose computer is at its shift limit. It starts when a shift is free there.';

/** The wait to show, or null: only a `shift_limit` wait with a valid time counts. */
export function freeShiftWaitOf(
  w: { reason?: string | null; since?: string | null } | null | undefined,
): BaWait | null {
  if (!w || w.reason !== 'shift_limit' || !w.since) return null;
  if (Number.isNaN(Date.parse(w.since))) return null;
  return { reason: 'shift_limit', since: w.since };
}

/** Why a `blocked` card is blocked: the open desk item holding it (the question or approval waiting on a manager). */
export const BlockedReasonSchema = z.object({
  deskItemId: z.uuid(),
  kind: z.string(),
  title: z.string(),
  /** More items hold the card when above zero. */
  others: z.number().int().default(0),
  /** The question is routed to an agent whose workstation is at its shift limit: it waits for a free shift. */
  wait: BaWaitSchema.optional(),
});
export type BlockedReason = z.infer<typeof BlockedReasonSchema>;

/** A queued build card the group's reservation holds for its builder: who, and what that builder works on. */
export const GroupReservationSchema = z.object({
  agentId: z.uuid(),
  name: z.string(),
  /** The card of the same group the builder is building; null when the builder is free (it is offered the card next). */
  workingOn: z.object({ id: z.uuid(), ref: z.string() }).nullable(),
  /** Free but its workstation is offline: the card waits until it is back, at most until `waitsUntil`. */
  online: z.boolean(),
  until: IsoTime,
  /**
   * The latest time the card waits for this holder: set while the holder is free and its workstation is offline (the
   * offline grace ends then, or the reservation if that is sooner); null or absent otherwise.
   */
  waitsUntil: IsoTime.nullable().optional(),
});
export type GroupReservation = z.infer<typeof GroupReservationSchema>;

/** An open repository hygiene finding on the card's repository (a conflict, failed auth, an unconfirmed branch, ...). */
export const CardHygieneSchema = z.object({
  kind: z.string(),
  repoName: z.string(),
  detail: z.string(),
});
export type CardHygiene = z.infer<typeof CardHygieneSchema>;

/** The project's budget when it affects this card (the card waits for, or runs under, a used-up or nearly used-up month). */
export const CardBudgetSchema = z.object({
  state: z.enum(['warning', 'paused', 'overridden']),
  /** Null for a viewer who may not see amounts. */
  percent: z.number().nullable(),
  resetsAt: IsoTime,
  canEdit: z.boolean(),
});
export type CardBudget = z.infer<typeof CardBudgetSchema>;

/** One open Desk item that waits on the viewer ("Waiting on you") and holds this card. */
export const WaitingOnYouSchema = z.object({
  deskItemId: z.uuid(),
  action: DeskHoldAction,
  /** The human label of the action: "approve design", "merge", "answer question", "test", ... */
  label: z.string(),
});
export type WaitingOnYou = z.infer<typeof WaitingOnYouSchema>;

export const BoardCardSchema = z.object({
  id: z.uuid(),
  ref: z.string(),
  title: z.string(),
  cardType: CardType,
  /** Set when the card runs on another workflow than the project's (a research card in a code project). */
  workflowKey: z.string().optional(),
  stage: z.string(),
  status: CardStatus,
  assignee: z.object({ agentId: z.uuid(), name: z.string() }).nullable(),
  /** `max(queuedAt, claimedAt, updatedAt)`, ISO; clients compute age. */
  updatedAt: IsoTime,
  queuedAt: IsoTime.nullable(),
  riskTier: RiskTier.nullable(),
  blocked: z.boolean(),
  reworkRound: z.number().int(),
  priority: z.number().int(),
  /** M4: the open bug card this (waiting) card waits on, for the Test column's "waiting on bug" state. */
  waitingOn: z
    .object({
      id: z.uuid(),
      ref: z.string(),
      /** Sub-workflow child the card waits for: what the chip shows (title and column only when the viewer may see the child). */
      title: z.string().nullable().optional(),
      column: z.string().nullable().optional(),
      projectKey: z.string().nullable().optional(),
      projectName: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  /**
   * Why a `waiting` card waits: a bug it spawned, the manager's merge approval, a running merge, DevOps, or the child
   * card of its sub-workflow step, or the merge check queue (`merge_check`).
   */
  waitingFor: z
    .enum(['bug', 'approval', 'finalizing', 'merge_check', 'devops', 'subworkflow', 'qa', 'approval_step'])
    .nullable()
    .optional(),
  /** An approval step: who the card waits for (absent outside approval steps). */
  approval: z
    .object({
      approverUserId: z.uuid(),
      approverName: z.string(),
      stageLabel: z.string(),
    })
    .nullable()
    .optional(),
  /** Manual QA: who the card waits for (absent outside the QA stages). */
  qa: z
    .object({
      state: z.enum(['steps', 'open']),
      assigneeUserId: z.uuid(),
      assigneeName: z.string(),
    })
    .nullable()
    .optional(),
  /** The card was started by a sub-workflow step of this parent card ("Started by APP-41"). */
  startedBy: z.object({ id: z.uuid(), ref: z.string() }).nullable().optional(),
  /** M4: suite (full E2E / regression) cards are marked on the board. */
  origin: z.string().optional(),
  /** Absent or `ok` for a workable card; see `WorkabilitySchema`. */
  workability: WorkabilitySchema.optional(),
  /** Loop breaker: the card is held back until `until` after `failures` failed shifts. */
  backoff: z.object({ until: IsoTime, failures: z.number().int() }).nullable().optional(),
  /** The architect's design is done but the card waits for its dependencies (`waitingFor`: refs not landed yet; empty: re-check queued). */
  designHeld: z.object({ waitingFor: z.array(z.string()) }).optional(),
  /** Present on a `blocked` card: the reason, so the card can say it. */
  blockedReason: BlockedReasonSchema.nullable().optional(),
  /** Present on a queued build card a group reservation holds for its builder (absent when nothing holds it). */
  groupReservation: GroupReservationSchema.optional(),
  /** Present on a card whose queued BA task waits for a free shift (every BA's workstation is at its limit), and since when. */
  baWait: BaWaitSchema.optional(),
  /** Open Desk items waiting on the viewer that hold this card, in Desk order. The server always sends it (empty when none). */
  waitingOnYou: z.array(WaitingOnYouSchema).optional(),
  /** Open hygiene findings on this card's repository (absent when none). */
  hygiene: z.array(CardHygieneSchema).optional(),
  /** Absent unless the project's budget is at the warning level or beyond. */
  budget: CardBudgetSchema.optional(),
  /** What the card has cost so far in the organization's currency (absent for viewers outside the organization). */
  spend: z.object({ totalMicros: z.number().int().nonnegative(), currency: z.string() }).optional(),
  /** The phase this card belongs to (a small chip on the card). */
  phase: z
    .object({ id: z.uuid(), ref: z.string(), assignment: z.enum(['proposed', 'confirmed']) })
    .nullable()
    .optional(),
  /** The card's latest merge check (absent when the card never entered the merge queue). */
  mergeCheck: MergeCheckBriefSchema.optional(),
});
export type BoardCard = z.infer<typeof BoardCardSchema>;

export const BoardColumnSchema = z.object({ name: z.string(), cards: z.array(BoardCardSchema) });
export type BoardColumn = z.infer<typeof BoardColumnSchema>;

/** `phaseId`: a phase id, or `none` for cards without a phase. */
export const BoardQuerySchema = z.object({
  projectId: z.uuid(),
  phaseId: z.union([z.uuid(), z.literal('none')]).optional(),
});
/** `GET /api/board?projectId=` : columns in display order (see `boardColumns`), cancelled cards omitted. */
export const BoardResponseSchema = z.object({
  projectId: z.uuid(),
  workflowKey: z.string(),
  columns: z.array(BoardColumnSchema),
});
export type BoardResponse = z.infer<typeof BoardResponseSchema>;

/** `GET /api/search/cards?q=` : cards of the viewer's projects whose ref starts with, or whose title contains, `q` (the command palette). */
export const CardSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(20).default(8),
});
export const CardSearchResponseSchema = z.object({
  cards: z.array(
    z.object({
      id: z.uuid(),
      ref: z.string(),
      title: z.string(),
      status: z.string(),
      projectKey: z.string(),
      projectName: z.string(),
    }),
  ),
});
export type CardSearchResponse = z.infer<typeof CardSearchResponseSchema>;

/** Done and cancelled cards leave the board this long after they were finished; the project's archive lists them (#51). */
export const CARD_ARCHIVE_AFTER_HOURS = 24;

/** `GET /api/archive?projectId=`: the archived cards of a project, newest finished first. Dates are `YYYY-MM-DD` (UTC days). */
export const ArchiveQuerySchema = z.object({
  projectId: z.uuid(),
  /** Matches the ref (prefix), the title or the ticket key (`externalRef`) of the card. */
  q: z.string().trim().max(100).optional(),
  status: z.enum(['done', 'cancelled']).optional(),
  agentId: z.uuid().optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type ArchiveQuery = z.infer<typeof ArchiveQuerySchema>;

export const ArchivedCardSchema = z.object({
  id: z.uuid(),
  ref: z.string(),
  title: z.string(),
  cardType: CardType,
  status: z.enum(['done', 'cancelled']),
  externalRef: z.string().nullable(),
  priority: z.number().int(),
  finishedAt: IsoTime,
  /** How a done card landed (`pr`, `push_branch`, `merge`), when known. */
  completionAction: z.string().nullable(),
  /** The agent that last handed the card over (null for a card that never had a shift). */
  lastAgent: z.string().nullable(),
});
export type ArchivedCard = z.infer<typeof ArchivedCardSchema>;

export const ArchiveResponseSchema = z.object({
  projectId: z.uuid(),
  afterHours: z.number().int(),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  cards: z.array(ArchivedCardSchema),
});
export type ArchiveResponse = z.infer<typeof ArchiveResponseSchema>;
