import { z } from 'zod';
import { UserAvatarSchema } from '../avatars/index.ts';
import { DecisionPolicy } from '../cards/types.ts';
import { CompensationResultSchema } from '../ceo/compensation.ts';
import { DecidedChangeSchema, DecidedEntrySchema, DecidedSubjectSchema } from '../ceo/decided-for-you.ts';
import { OPERATOR_KINDS } from '../ceo/operator.ts';
import { ConsultationReportEntrySchema } from '../consultations/audit.ts';
import { DeskItemDecisionSchema } from '../desk/choices.ts';
import { DeskLevel, DeskLevelReason } from '../desk/levels.ts';
import { DeskPasskeyApprovalSchema, DeskPasskeyAssertionSchema } from '../desk/passkey-approval.ts';
import { DeskDecisionDevice, DeskItemKind, DeskItemStatus, DeskOptionSchema } from '../events/desk.ts';
import { LedgerScope } from '../events/ledger.ts';
import { EscalationStepSchema } from '../intake/index.ts';
import { ReleaseProposalViewSchema, ShipReleaseApprovalSchema } from '../release/dto.ts';
import { FloorDigestSchema } from '../reporter/index.ts';
import { IsoTime } from './common.ts';
import { DigestItemDtoSchema } from './digest.ts';
import { PhaseDeskBlockSchema } from './phases.ts';
import { WorkstationHoldDtoSchema } from './workstation-holds.ts';

export const DeskLedgerChoiceSchema = z.object({
  /** "Add to ledger as": feature (card requirement), decision (project log) or standing order (every agent). */
  scope: LedgerScope.default('decision'),
  title: z.string().min(1).max(300).optional(),
  /** Standing orders only: apply to every project of the organization instead of this project. */
  orgWide: z.boolean().optional(),
});
export type DeskLedgerChoice = z.infer<typeof DeskLedgerChoiceSchema>;

/** Waiting on you, or For your information. */
export const DeskAttention = z.enum(['waiting', 'fyi']);
export type DeskAttention = z.infer<typeof DeskAttention>;

/** The action a Waiting on you item asks of the owner. */
export const DeskHoldAction = z.enum([
  'approve_design',
  'merge',
  'answer_question',
  'approve_deploy',
  'approve_release',
  'other',
]);
export type DeskHoldAction = z.infer<typeof DeskHoldAction>;

/** What a Waiting on you item holds: the action, a human label ("approve design") and its subject. */
export const DeskHoldSchema = z.object({
  action: DeskHoldAction,
  label: z.string(),
  subject: z.object({
    kind: z.enum(['card', 'deploy', 'release', 'request', 'other']),
    id: z.string().nullable(),
    /** The card ref, the release version, ... */
    ref: z.string().nullable(),
  }),
});
export type DeskHold = z.infer<typeof DeskHoldSchema>;

/** One entry of an item's attention trail: released to FYI, closed by the system, or waiting again. */
export const DeskAttentionStepSchema = z.object({
  at: IsoTime,
  kind: z.enum(['released', 'closed', 'waiting_again']),
  note: z.string(),
});
export type DeskAttentionStep = z.infer<typeof DeskAttentionStepSchema>;

/** A `ci_blocked` item ("<Env> is blocked: CI fails in …"): one failing repository, its failing jobs and its CI link. */
export const DeskCiBlockedRepoSchema = z.object({
  repoName: z.string(),
  commit: z.string(),
  state: z.string(),
  link: z.string(),
  jobs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      summary: z.string(),
      failingStep: z.object({ name: z.string(), command: z.string() }).nullable(),
      logTail: z.array(z.string()),
    }),
  ),
});
export type DeskCiBlockedRepo = z.infer<typeof DeskCiBlockedRepoSchema>;

export const DeskItemDtoSchema = z.object({
  id: z.uuid(),
  kind: DeskItemKind,
  subkind: z.string().nullable(),
  status: DeskItemStatus,
  routedTo: z.enum(['manager', 'agent']),
  title: z.string(),
  body: z.string(),
  /** What the asker was doing when the question came up. */
  doing: z.string(),
  options: z.array(DeskOptionSchema),
  /** Option id. */
  recommendation: z.string().nullable(),
  /**
   * What the owner can decide and what is recommended: set on every open item that asks something, null on plain
   * notices and closed items. Every choice maps to an existing call; a note is never required.
   */
  decision: DeskItemDecisionSchema.nullable().optional(),
  blocking: z.boolean(),
  pinned: z.boolean(),
  /** Urgent items (pinned) carry a badge. */
  urgent: z.boolean(),
  affectedCardIds: z.array(z.uuid()),
  affectedCount: z.number().int().nonnegative(),
  askedBy: z.object({
    kind: z.enum(['agent', 'user', 'system']),
    agentId: z.uuid().nullable(),
    agentName: z.string().nullable(),
    role: z.string().nullable(),
    /** A colleague who asks: their name (null for agents and the system). */
    userName: z.string().nullable().optional(),
  }),
  /** The project's key (the Desk row shows it next to the asker). */
  project: z.object({ key: z.string() }).nullable().optional(),
  card: z
    .object({
      id: z.uuid(),
      ref: z.string(),
      title: z.string(),
      stage: z.string(),
      status: z.string(),
      projectKey: z.string(),
    })
    .nullable(),
  projectId: z.uuid().nullable(),
  /** Ledger entries that matched the question when it was asked (duplicate check). */
  dedupEntries: z.array(z.object({ id: z.uuid(), scope: LedgerScope, title: z.string(), body: z.string() })),
  answer: z.string().nullable(),
  answerOption: z.string().nullable(),
  answeredAt: IsoTime.nullable(),
  answeredByName: z.string().nullable(),
  /** The manager who answered and their picture (null: initials). */
  answeredByUserId: z.uuid().nullable().optional(),
  answeredByAvatar: UserAvatarSchema.nullable().optional(),
  /** The agent that answered, for its face. */
  answeredByAgentId: z.uuid().nullable().optional(),
  decisionPolicy: DecisionPolicy.nullable(),
  /** M7: who looked at the question on its way to the desk (senior peer, BA), and who answered it. */
  escalationTrail: z.array(EscalationStepSchema).optional(),
  /** How often the same subject was raised while this item was open (1: once). */
  repeatCount: z.number().int().min(1).optional(),
  /** A hint about the item (a waiting large-merge approval the project setting now allows to merge without you). */
  hint: z.string().nullable().optional(),
  /** M7: the intake whose ticket this mapping question (`subkind 'unmapped_ticket'`) is about. */
  intakeId: z.uuid().nullable().optional(),
  /** M7: set when an agent (not the manager) answered the question. */
  answeredByAgentName: z.string().nullable().optional(),
  /** The role of that agent (`ceo`: the item shows as a CEO decision). */
  answeredByAgentRole: z.string().nullable().optional(),
  /** M5: the items of a digest rating item (`kind 'rating'`), for rating them in place. */
  digestItems: z.array(DigestItemDtoSchema).optional(),
  /** The interest a digest rating item belongs to (a link to its digest tab). */
  interest: z.object({ id: z.uuid(), name: z.string() }).nullable().optional(),
  /** Phases: the phase a `phase_proposal`, `phase_done` or `phase_results` item is about (live data). */
  phase: PhaseDeskBlockSchema.nullable().optional(),
  /** A `ship_release` item: the live release proposal (recommendation, preview, component bumps). */
  release: ReleaseProposalViewSchema.nullable().optional(),
  /** A24 (`workstation_hold`): the live state of the hold this item is about. */
  hold: WorkstationHoldDtoSchema.nullable().optional(),
  /** A question a project setup waits on: the setup job, for "Back to the setup" (`/new/<jobId>`). */
  setupJobId: z.uuid().optional(),
  /** Part B: the BA's note on this item (context, how often it was asked, a recommendation). */
  baNote: z.string().nullable().optional(),
  baNoteAt: IsoTime.nullable().optional(),
  /** Part B: how the routing handled the item (`passed`: the BA looked at it; `released`: the BA ran out of time). */
  triage: z.enum(['none', 'pending', 'passed', 'released', 'dismissed', 'merged']).optional(),
  supersededBy: z.uuid().nullable().optional(),
  /** Part B: the standing BA chat the report links to. */
  chatThreadId: z.uuid().nullable().optional(),
  /** Part B: the structured digest behind a floor report. */
  floor: FloorDigestSchema.nullable().optional(),
  /** Budget notices: the project the notice is about ("Raise budget" and "Override" act on it). */
  budgetProject: z
    .object({ projectId: z.uuid(), projectKey: z.string(), interestId: z.uuid().optional() })
    .nullable()
    .optional(),
  /** Workstation notices (`claude_auth_expired`, `mcp_needs_sign_in`): which workstation, for the Integrations deep link. */
  data: z
    .object({
      workstationId: z.string().optional(),
      key: z.string().optional(),
      /** A `requirement_gap` item: the identity of the missing list shown, sent back with Finish anyway. */
      gapListKey: z.string().max(80).optional(),
      /** A `playbook_input_needed` notice: the guided session that waits for the owner's answers. */
      threadId: z.uuid().optional(),
      /** A `tool` item (install a tool on a computer): what is asked and whether it is on the trusted list. */
      toolId: z.string().max(80).optional(),
      toolLabel: z.string().max(80).optional(),
      toolVersion: z.string().max(40).optional(),
      toolSizeBytes: z.number().int().optional(),
      onList: z.boolean().optional(),
      /** A `ceo_recommendation` item: the action class and name of what Ada proposes ('agent.hire', 'hire'). */
      actionClass: z.string().max(60).optional(),
      action: z.string().max(60).optional(),
      needsPasskey: z.boolean().optional(),
      toolWhy: z.string().max(300).optional(),
      agentName: z.string().max(120).optional(),
      /** `ceo_permission` items ("authorize this execution"): what the runtime wants to run, and until when it waits. */
      askId: z.string().optional(),
      turnId: z.string().optional(),
      tool: z.string().optional(),
      input: z.string().optional(),
      reason: z.string().optional(),
      expiresAt: z.string().optional(),
      /** Journey items (`journey_gate`, `journey_wait_escalated`, `journey_wait_link`): the wait the desk buttons act on. */
      waitId: z.string().optional(),
      instanceId: z.string().optional(),
      recordId: z.string().optional(),
      stepId: z.string().optional(),
      /** easy-runner-setup (`workstation_local_step`): the copy-paste command and the step kind for its sentence. */
      command: z.string().max(900).optional(),
      stepKind: z.string().max(60).optional(),
      /** GWP-934: the workstation's operating system (`process.platform`), so a Mac gets its own step sentence. */
      platform: z.string().max(40).optional(),
      /** gate-fixes-5 (R7): a held item's notice: the local command that refuses it (`<cli> deny <id>`). */
      denyCommand: z.string().max(900).optional(),
      /** A grouped workstation hold: every step one yes runs, in order, and the steps that run without a yes. */
      actions: z.array(z.string().max(300)).max(50).optional().catch(undefined),
      ranWithout: z.array(z.string().max(300)).max(20).optional().catch(undefined),
      /** UAT 1.10.0 finding 3: a DevOps request waiting for this workstation switch (and the names the Desk shows). */
      devopsSwitch: z.string().max(40).optional(),
      switchLabel: z.string().max(80).optional(),
      workstationName: z.string().max(200).optional(),
      /**
       * gate-fixes-3 (d): a DevOps switch item's "Allow once / Always allow" data (the request is `requestId`): the exact
       * command the runner's guard refused, which buttons are offered, and the folder "Always allow" adds.
       */
      exactCommand: z.string().max(8000).optional(),
      allowOnce: z.boolean().optional(),
      allowAlways: z.boolean().optional(),
      alwaysPath: z.string().max(4000).optional(),
      /** `video_manual_post`: the Reels copy download and the video post the owner posts by hand. */
      downloadPath: z.string().max(500).optional(),
      postPath: z.string().max(500).optional(),
      /** `gate` for an escalated gate (the desk hides "Continue the journey"). */
      waitKind: z.string().optional(),
      /** Runner-offline items (`form_offline_link`, `form_offline_hold_expired`): strings only, never an email address. */
      requestId: z.string().optional(),
      /** The DevOps request this item is about (the web app offers Cancel and Retry for it). */
      devopsRequestId: z.string().optional(),
      /** A grouped workstation hold: the DevOps requests waiting in it (each gets its own Cancel). */
      devopsRequestIds: z.array(z.string()).max(50).optional(),
      formId: z.string().optional(),
      formTitle: z.string().optional(),
      clientReference: z.string().optional(),
      recordName: z.string().optional(),
      attemptedAt: z.string().optional(),
      linkSentAt: z.string().optional(),
      linkExpiresAt: z.string().optional(),
      journeyName: z.string().optional(),
      linkId: z.string().optional(),
      /** `release_signature` items: the release and target waiting for a signature, and where the release sheet opens. */
      releaseId: z.string().optional(),
      targetId: z.string().optional(),
      version: z.string().optional(),
      targetName: z.string().optional(),
      env: z.string().optional(),
      commit: z.string().optional(),
      projectKey: z.string().optional(),
      /** `ci_blocked` items: the project the actions act on (with `env`) and each failing repository. */
      projectId: z.string().optional(),
      repos: z.array(DeskCiBlockedRepoSchema).max(50).optional().catch(undefined),
      /** `ci_blocked` items: the open fix cards of the failing streak (live; absent: none). */
      fixCards: z
        .array(z.object({ ref: z.string(), title: z.string(), status: z.string() }))
        .max(10)
        .optional()
        .catch(undefined),
      /** code v7 design gate (`approval_step` at the gate): the existing design report the owner approves. */
      design: z
        .object({ reportPath: z.string().nullable(), commit: z.string().nullable(), summary: z.string() })
        .optional(),
    })
    .optional(),
  /** The CEO agent (docs/design/ceo-agent-v2.md section 6): the action that answered or handled the item (Undo), and its recommendation. */
  ceo: z
    .object({
      actionId: z.uuid().nullable(),
      agentName: z.string().nullable(),
      reason: z.string().nullable(),
      confidence: z.number().nullable(),
      undoable: z.boolean(),
      recommendation: z
        .object({
          actionId: z.uuid(),
          option: z.string().nullable(),
          text: z.string().nullable(),
          reason: z.string(),
          confidence: z.number(),
          /** The resolution this recommendation maps to on the item (see `recommendedChoiceOf`), or null. */
          choice: z.string().nullable().optional(),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  /** `ceo_decision` items: one decision the CEO took on its own, and where its review by the owner stands. */
  ceoDecision: z
    .object({
      question: z.string(),
      decision: z.string(),
      reason: z.string(),
      confidence: z.number().nullable(),
      ceoName: z.string().nullable(),
      class: z.string().nullable(),
      source: z.enum(['act', 'chain']),
      /** The question the CEO answered (when the decision answered one). */
      questionItemId: z.uuid().nullable(),
      /** The owner acknowledged or corrected it (a decision recorded on a resolved question is open for review until then). */
      reviewed: z.boolean().optional(),
      correction: z
        .object({
          text: z.string(),
          at: IsoTime,
          applied: z.string().nullable(),
          /** The way back the owner took with the correction (a revert card, the previous release, a new hire). */
          compensation: CompensationResultSchema.nullable().optional(),
          /** pending: the BA is analysing; analysed: the CEO's turn; lesson: the BA finalises; done: concluded. */
          review: z.enum(['pending', 'analysed', 'lesson', 'done']),
          analysis: z.string().nullable(),
          lesson: z.string().nullable(),
          /** The BA's assessment of what already happened because of the decision. */
          consequences: z.string().nullable().optional(),
          /** The fix cards the BA proposed in its analysis (not created yet). */
          proposedCards: z
            .array(
              z.object({
                title: z.string(),
                project: z.string(),
                change: z.string(),
                acceptanceCriteria: z.array(z.string()),
              }),
            )
            .optional(),
          noFixReason: z.string().nullable().optional(),
          /** The CEO's reply: its stance, what it got wrong, and comments on the proposed cards. */
          ceoReply: z
            .object({
              stance: z.enum(['agree', 'disagree']).nullable(),
              reflection: z.string().nullable(),
              cardChanges: z.string().nullable(),
              /** The lesson was recorded by the server because the CEO could not reply. */
              withoutCeo: z.boolean(),
              at: IsoTime.nullable(),
            })
            .nullable()
            .optional(),
          /** The BA's final turn: what it did and the fix cards it created. */
          final: z
            .object({
              summary: z.string(),
              cards: z.array(
                z.object({ cardId: z.uuid(), ref: z.string(), title: z.string(), projectKey: z.string() }),
              ),
              skipped: z.array(z.string()),
              fallback: z.boolean(),
              at: IsoTime.nullable(),
            })
            .nullable()
            .optional(),
        })
        .nullable(),
      acknowledgedAt: IsoTime.nullable(),
    })
    .nullable()
    .optional(),
  /** The CEO's daily report: the actions of the last 24 hours (for Undo) and the training scores. */
  ceoReport: z
    .object({
      actions: z.array(
        z.object({
          id: z.uuid(),
          class: z.string(),
          mode: z.string(),
          status: z.string(),
          subject: z.string(),
          undoable: z.boolean(),
          /** The owner may correct this decision ("I'd rather you hadn't"). */
          correctable: z.boolean().optional(),
        }),
      ),
      /** "Decided for you": the decisions taken for the owner since the last report (GW2-07 4.2). */
      decidedForYou: z.array(DecidedEntrySchema).optional(),
      /** "Handled by the team": what the team closed without asking (GW2-07 3). */
      handledByTeam: z
        .object({
          entries: z.array(
            z.object({
              decisionId: z.uuid(),
              at: z.string(),
              what: z.string(),
              subject: DecidedSubjectSchema.nullable(),
              change: DecidedChangeSchema.nullable(),
            }),
          ),
          more: z.number().int(),
          moreWhat: z.string(),
        })
        .optional(),
      /** "Team consultations": outcomes of the consultations that ended since the last report, never their turns. */
      consultations: z
        .object({ entries: z.array(ConsultationReportEntrySchema), more: z.number().int() })
        .optional(),
      /** Off-board jobs that keep coming back ("Things you keep asking me"). */
      repeats: z
        .array(
          z.object({
            id: z.string(),
            key: z.string(),
            suggestion: z.enum(['feature', 'skill', 'automation']),
            count7: z.number().int(),
            count30: z.number().int(),
            projectKey: z.string().nullable(),
            jobs: z.array(z.object({ id: z.string(), title: z.string(), at: z.string() })),
            detectedAt: z.string(),
          }),
        )
        .optional(),
      /** Order turns of the last 24 hours (full-power standing orders), each correctable. */
      orderTurns: z
        .array(
          z.object({
            turnId: z.string(),
            at: z.string(),
            entryId: z.string(),
            orderTitle: z.string(),
            outcome: z.enum(['running', 'done', 'declined', 'failed']),
            summary: z.string(),
            commands: z.array(z.string()),
            ask: z.string().nullable(),
            corrected: z.boolean(),
          }),
        )
        .optional(),
      /** What the operator loop did in the last 24 hours ("What I did"): each action with its link and reason. */
      operator: z
        .array(
          z.object({
            key: z.string(),
            kind: z.enum(OPERATOR_KINDS),
            at: z.string(),
            saw: z.string(),
            did: z.string(),
            outcome: z.enum(['acted', 'woke_ada', 'left_for_owner', 'reported', 'failed']),
            link: z
              .object({ kind: z.enum(['card', 'devops', 'desk', 'ci']), id: z.string(), label: z.string() })
              .optional(),
            why: z.string().optional(),
            actionId: z.string().optional(),
          }),
        )
        .optional(),
      scores: z.array(z.object({ class: z.string(), agreed: z.number().int(), total: z.number().int() })),
      fallback: z.boolean(),
    })
    .nullable()
    .optional(),
  /** False for members who may see but not answer (owner_only on a shared card). */
  canAnswer: z.boolean(),
  /** S-B2 follow-up and chase: present once the item was nudged or snoozed by you (`snoozedUntil` is your own snooze). */
  followUp: z
    .object({
      nudgedAt: IsoTime.nullable(),
      nudgeCount: z.number().int(),
      snoozedUntil: IsoTime.nullable(),
    })
    .optional(),
  /** Waiting on you (something cannot move until you act) or For your information. Set on every item by the server. */
  attention: DeskAttention.optional(),
  /** What a waiting item holds: the action you must take and its subject. Null for FYI items. */
  holds: DeskHoldSchema.nullable().optional(),
  /** Why an item stopped waiting on you, e.g. "GWP-45 merged at 01:57, no longer needs you" (org time zone). */
  releasedNote: z.string().nullable().optional(),
  /** Releases, system closes and re-arms of the item, oldest first. */
  attentionTrail: z.array(DeskAttentionStepSchema).optional(),
  /** Open FYI item that Dismiss (one click) and Mark all as read may close: closing it does nothing else. */
  markReadable: z.boolean().optional(),
  /** Closed item that was dismissed as read: Restore puts it back on the Desk. */
  restorable: z.boolean().optional(),
  /**
   * The decision level the server worked out from its own row on read (never from a request), why, and the sentence the
   * Desk shows. The server always sets all three; an item without them is shown as needing a passkey.
   */
  level: DeskLevel.optional(),
  levelReason: DeskLevelReason.optional(),
  levelText: z.string().optional(),
  /** Set exactly when approving this item needs a passkey bound to its version (a merge, an approval step, a release). */
  passkeyApproval: DeskPasskeyApprovalSchema.nullable().optional(),
  createdAt: IsoTime,
});
export type DeskItemDto = z.infer<typeof DeskItemDtoSchema>;

export const DeskQuerySchema = z.object({
  projectId: z.uuid().optional(),
  status: z.enum(['open', 'closed', 'all']).default('open'),
  /** `true`: only the items the caller has snoozed (the Snoozed view). */
  snoozed: z.enum(['true', 'false']).optional(),
});
export type DeskQuery = z.infer<typeof DeskQuerySchema>;

/** `GET /api/desk`: items ordered pinned DESC, blocking DESC, affected count DESC, age ASC. */
export const DeskListResponseSchema = z.object({
  items: z.array(DeskItemDtoSchema),
  counts: z.object({
    open: z.number().int(),
    blocking: z.number().int(),
    urgent: z.number().int(),
    /** CEO decisions waiting for the owner's review: informational, not part of `open`. */
    ceoDecisions: z.number().int().optional(),
    /** A24: holds waiting for the user's approval on their own workstations (the Workstations nav badge). */
    workstationHolds: z.number().int().optional(),
    /** Open items you have snoozed (left out when none): hidden from the list and from the counts above until they come back. */
    snoozed: z.number().int().optional(),
    /** Open items Waiting on you (the same number as `open` and the app badge). */
    waiting: z.number().int().optional(),
    /** Open items For your information (not part of `open`). */
    fyi: z.number().int().optional(),
  }),
});
export type DeskListResponse = z.infer<typeof DeskListResponseSchema>;

export const DeskItemParamsSchema = z.object({ id: z.uuid() });

/** What was decided on a closed Desk item (the history line). */
export const DeskDecision = z.enum(['answered', 'approved', 'rejected', 'acknowledged', 'dismissed']);
export type DeskDecision = z.infer<typeof DeskDecision>;

/** The trace of a decision Ada carried out on the owner's word (GWP-606). */
export const DeskViaAdaSchema = z.object({
  words: z.string(),
  threadId: z.uuid(),
  messageId: z.uuid(),
});
export type DeskViaAda = z.infer<typeof DeskViaAdaSchema>;

/** Where the owner's message of a decision via Ada opens: their conversation with Ada, at that message. */
export const viaAdaMessageLink = (v: Pick<DeskViaAda, 'threadId' | 'messageId'>): string =>
  `/ceo-chat/${v.threadId}#message-${v.messageId}`;

/** The trace line on the resolved item and in the card thread. */
export const viaAdaLine = (ownerName: string, words: string): string =>
  `Decided by ${ownerName} via Ada: "${words}"`;

/** The trace of a decision the owner gave from their Apple Watch: the words, the prompt it answered, the watch. */
export const DeskViaWatchSchema = z.object({
  words: z.string(),
  promptId: z.uuid(),
  deviceLabel: z.string(),
});
export type DeskViaWatch = z.infer<typeof DeskViaWatchSchema>;

/** One line of "What you decided": a closed item the caller could act on, newest first. */
export const DeskHistoryEntrySchema = z.object({
  id: z.uuid(),
  kind: DeskItemKind,
  subkind: z.string().nullable(),
  title: z.string(),
  askedBy: z.object({
    kind: z.enum(['agent', 'user', 'system']),
    agentId: z.uuid().nullable(),
    agentName: z.string().nullable(),
    role: z.string().nullable(),
    userName: z.string().nullable(),
  }),
  project: z.object({ key: z.string() }).nullable(),
  card: z.object({ ref: z.string(), title: z.string() }).nullable(),
  decision: DeskDecision,
  /** The answer text or the chosen option's label (max 500 characters). */
  answer: z.string().nullable(),
  decidedBy: z.object({
    kind: z.enum(['user', 'agent', 'system']),
    name: z.string().nullable(),
    userId: z.uuid().nullable(),
    agentId: z.uuid().nullable(),
    avatar: UserAvatarSchema.nullable(),
  }),
  decidedAt: IsoTime,
  /** Null with a person deciding: decided before the device was recorded. */
  device: DeskDecisionDevice.nullable(),
  restorable: z.boolean(),
  /** Decided on the owner's word, carried out by Ada: the owner's words and the message they came from. */
  viaAda: DeskViaAdaSchema.nullable().optional(),
  /** Decided by the owner from their watch: the words, the prompt and the watch. */
  viaWatch: DeskViaWatchSchema.nullable().optional(),
});
export type DeskHistoryEntry = z.infer<typeof DeskHistoryEntrySchema>;

export const DeskHistoryQuerySchema = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25),
  projectId: z.uuid().optional(),
});
export type DeskHistoryQuery = z.infer<typeof DeskHistoryQuerySchema>;

export const DeskHistoryResponseSchema = z.object({
  entries: z.array(DeskHistoryEntrySchema),
  nextCursor: z.string().nullable(),
});
export type DeskHistoryResponse = z.infer<typeof DeskHistoryResponseSchema>;

/** `POST /api/desk/:id/answer` */
export const AnswerDeskItemRequestSchema = z.object({
  answer: z.string().min(1).max(20000),
  optionId: z.string().min(1).optional(),
  ledger: DeskLedgerChoiceSchema.default({ scope: 'decision' }),
  /** "Remember this for the CEO": the answer is kept as an owner rule (only the organization Owner's answers count). */
  remember: z.boolean().optional(),
  /** The answer keeps the card parked until this condition holds (the card is not returned to the queue). */
  keepBlockedUntil: z.string().trim().min(1).max(500).optional(),
});
export type AnswerDeskItemRequest = z.infer<typeof AnswerDeskItemRequestSchema>;

export const AnswerDeskItemResponseSchema = z.object({
  item: DeskItemDtoSchema,
  ledgerEntryId: z.uuid(),
  unblockedCardIds: z.array(z.uuid()),
});
export type AnswerDeskItemResponse = z.infer<typeof AnswerDeskItemResponseSchema>;

/** `POST /api/desk/:id/resolve` (approvals, escalations, alerts) */
export const ResolveDeskItemRequestSchema = z.object({
  resolution: z.enum(['approved', 'rejected', 'acknowledged']),
  editedBody: z.string().max(20000).optional(),
  note: z.string().max(2000).optional(),
  /** Approving a standing-order proposal that repeats a live order: `merge` puts its wording into that order. */
  onDuplicate: z.literal('merge').optional(),
  /** Q69: approving "where should this playbook run?" names one of the person's own workstations (the item's options). */
  workstationId: z.uuid().optional(),
  /** Approving a Ship release item: the version, component levels and notes the owner chose. */
  release: ShipReleaseApprovalSchema.optional(),
  /** Approving a merge or a release that needs a passkey: the signed assertion for the challenge of this item. */
  passkey: DeskPasskeyAssertionSchema.optional(),
  /**
   * A DevOps switch item: `always` also turns the switch on (the same as `POST /api/devops/requests/:id/resolve`);
   * ignored for other items.
   */
  scope: z.enum(['once', 'always']).optional(),
  /** Finish anyway on a requirement gap: the `data.gapListKey` of the list shown; a changed list is refused (409). */
  gapListKey: z.string().min(8).max(80).optional(),
});
export type ResolveDeskItemRequest = z.infer<typeof ResolveDeskItemRequestSchema>;

/**
 * `POST /api/desk/:id/decide`: one choice of the item's `decision`, carried out through the existing command of its
 * effect (the same command its button calls). The passkey and the release are passed on as on `/resolve`.
 */
export const DecideDeskItemRequestSchema = z.object({
  choiceId: z.string().min(1).max(80),
  /** Always optional: without one the command records its fixed default. */
  note: z.string().max(2000).optional(),
  release: ShipReleaseApprovalSchema.optional(),
  passkey: DeskPasskeyAssertionSchema.optional(),
  /** Finish anyway on a requirement gap: the `data.gapListKey` of the list shown, as on `/resolve`. */
  gapListKey: z.string().min(8).max(80).optional(),
});
export type DecideDeskItemRequest = z.infer<typeof DecideDeskItemRequestSchema>;
export const DecideDeskItemResponseSchema = z.object({ item: DeskItemDtoSchema });
export type DecideDeskItemResponse = z.infer<typeof DecideDeskItemResponseSchema>;

export const DismissDeskItemRequestSchema = z.object({ note: z.string().max(2000).optional() });

/** `POST /api/desk/mark-read` and `POST /api/desk/restore`: the items shown (each is checked again on the server). */
export const DeskIdsRequestSchema = z.object({ ids: z.array(z.uuid()).min(1).max(1000) });
export type DeskIdsRequest = z.infer<typeof DeskIdsRequestSchema>;

/** Why an item of a mark-read or restore request was left alone. */
export const DeskSkipReason = z.enum([
  'waiting',
  'needs_decision',
  'not_allowed',
  'not_open',
  'not_found',
  'not_restorable',
  'superseded',
]);
export type DeskSkipReason = z.infer<typeof DeskSkipReason>;
export const DeskSkipSchema = z.object({ id: z.uuid(), reason: DeskSkipReason });
export type DeskSkip = z.infer<typeof DeskSkipSchema>;

/** `POST /api/desk/mark-read`: Mark all as read and the one-click Dismiss of an FYI item. */
export const MarkDeskItemsReadResponseSchema = z.object({
  /** Closed by this request (Undo restores exactly these). */
  dismissed: z.array(z.uuid()),
  alreadyDismissed: z.array(z.uuid()),
  skipped: z.array(DeskSkipSchema),
});
export type MarkDeskItemsReadResponse = z.infer<typeof MarkDeskItemsReadResponseSchema>;

/** `POST /api/desk/restore`: dismissed-as-read items back on the Desk. */
export const RestoreDeskItemsResponseSchema = z.object({
  restored: z.array(z.uuid()),
  alreadyOpen: z.array(z.uuid()),
  skipped: z.array(DeskSkipSchema),
});
export type RestoreDeskItemsResponse = z.infer<typeof RestoreDeskItemsResponseSchema>;

/** `POST /api/desk/:id/ceo-decision/correct` */
export const CorrectCeoDecisionRequestSchema = z
  .object({
    correction: z.string().trim().min(1).max(4000),
    /** Also undo the decision now, where there is a clean way (re-open the question the CEO answered). */
    applyNow: z.boolean().default(false),
    /** Accept the way back on offer for a decision that cannot be undone (GW2-07 4.3): unticked is a decline. */
    compensate: z.boolean().default(false),
  })
  .refine((v) => !v.compensate || !v.applyNow, {
    message: 'take one way back at a time: undo or the offer',
    path: ['compensate'],
  });
export type CorrectCeoDecisionRequest = z.infer<typeof CorrectCeoDecisionRequestSchema>;
export const CorrectCeoDecisionResponseSchema = z.object({
  reviewId: z.uuid(),
  memoryId: z.uuid(),
  applied: z.string().nullable(),
  compensation: CompensationResultSchema.nullable(),
});
export type CorrectCeoDecisionResponse = z.infer<typeof CorrectCeoDecisionResponseSchema>;

/** `POST /api/desk/ceo-decisions/acknowledge-all` */
export const AcknowledgeAllCeoDecisionsResponseSchema = z.object({ acknowledged: z.number().int() });
export type AcknowledgeAllCeoDecisionsResponse = z.infer<typeof AcknowledgeAllCeoDecisionsResponseSchema>;
