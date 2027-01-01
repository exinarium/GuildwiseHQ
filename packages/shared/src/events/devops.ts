import { z } from 'zod';
import { BootstrapStepKeySchema } from '../bootstrap/steps.ts';
import { DEVOPS_CLOSE_OUTCOMES, REPAIR_GROUNDS } from '../ceo/devops-follow.ts';
import { ConflictMoveSchema } from '../devops/conflict-move.ts';
import { REPAIR_DECISIONS, RepairRequestSchema } from '../devops/repair.ts';
import { DevOpsRuntimeRefusalSchema } from '../devops/runtime-refusal.ts';
import { HygieneSpecSchema } from '../hygiene/index.ts';
import { defineEvent, Id } from './define.ts';

/** What the workstation's DevOps engineer may do without asking (`workstations.devops_access`). */
export const DevOpsAccessSchema = z.object({
  allowInstall: z.boolean().default(false),
  allowDocker: z.boolean().default(false),
  allowedPaths: z.array(z.string()).default([]),
  /** Removed in 1.10.0 (no root path for the runner); kept so older events replay. Always false from now on. */
  sudo: z.boolean().default(false),
});
export type DevOpsAccess = z.infer<typeof DevOpsAccessSchema>;
export const DEFAULT_DEVOPS_ACCESS: DevOpsAccess = {
  allowInstall: false,
  allowDocker: false,
  allowedPaths: [],
  sudo: false,
};

export const DevOpsRequester = z.object({
  kind: z.enum(['user', 'agent', 'system']),
  id: z.string().nullable(),
  name: z.string().optional(),
});
export type DevOpsRequester = z.infer<typeof DevOpsRequester>;

/** Where an "Ask DevOps" request was started (additive; absent on older clients). */
export const DevOpsRequestOrigin = z.enum([
  'app',
  'palette',
  'card',
  'desk',
  'workstation',
  'chat',
  'conflict',
  /** Filed by the CEO (`aom ceo act devops`); DevOps works behind the CEO. */
  'ceo',
  /** Routine repository housekeeping left something it could not do safely (a worktree with unsaved work, ...). */
  'housekeeping',
]);
export type DevOpsRequestOrigin = z.infer<typeof DevOpsRequestOrigin>;

/** The kinds of DevOps request the server files itself; each reader handles every one (Record<DevOpsRequestKind, ...>). */
export const DEVOPS_REQUEST_KINDS = ['run', 'recipe', 'run_scan', 'deploy_scan', 'bootstrap'] as const;
export type DevOpsRequestKind = (typeof DEVOPS_REQUEST_KINDS)[number];
/** The kind of a stored request context, or undefined for none or a kind this version does not know. */
export const asDevopsRequestKind = (x: unknown): DevOpsRequestKind | undefined =>
  typeof x === 'string' && (DEVOPS_REQUEST_KINDS as readonly string[]).includes(x)
    ? (x as DevOpsRequestKind)
    : undefined;

/** The page, project, card and so on the user was looking at when they asked; rendered into the DevOps brief. */
export const DevOpsRequestContextSchema = z
  .object({
    route: z.string().max(500).optional(),
    projectId: z.uuid().optional(),
    workstationId: z.uuid().optional(),
    cardId: z.uuid().optional(),
    deskItemId: z.uuid().optional(),
    repoId: z.uuid().optional(),
    errorText: z.string().max(4000).optional(),
    /** A `run` request ("Run this branch"): the run environment the DevOps engineer sets up. */
    requestKind: z.enum(DEVOPS_REQUEST_KINDS).optional(),
    /** A `bootstrap` request ("Ask ... to look" on a failed Start-the-project step): the job and its step. */
    jobId: z.uuid().optional(),
    step: BootstrapStepKeySchema.optional(),
    /** A `recipe` request the CEO filed from the Owner's own turn: a trial of the unapproved recipe is allowed (section 10). */
    ownerTurn: z.boolean().optional(),
    /** A `run_scan`/`deploy_scan` request ("Scan with DevOps"): read-only, ends with `aom setup propose`. */
    scanArea: z.enum(['run', 'deploy']).optional(),
    /** What the user typed in the scan dialog (for the DevOps brief). */
    scanNote: z.string().max(2000).optional(),
    /** A `recipe` request: the project key the recipe is for. */
    projectKey: z.string().max(10).optional(),
    envId: z.uuid().optional(),
    /** The saved run plan was replayed first and failed: why, with the tail of the failing log (for the DevOps brief). */
    replayFailure: z.string().max(12000).optional(),
    /** runner-authority-fixes T7: a working-branch conflict request: the clone and branch the runner may move forward. */
    localPath: z.string().max(4000).optional(),
    workingBranch: z.string().max(300).optional(),
    /** A `housekeeping` request: the branch and worktree routine housekeeping left alone, and the rule that refused it. */
    branch: z.string().max(300).optional(),
    path: z.string().max(4000).optional(),
    rule: z.string().max(40).optional(),
  })
  .superRefine((c, ctx) => {
    if (c.requestKind === 'bootstrap' && (!c.jobId || !c.step))
      ctx.addIssue({ code: 'custom', message: 'a bootstrap request names its jobId and step' });
  });
export type DevOpsRequestContext = z.infer<typeof DevOpsRequestContextSchema>;

export const DevOpsRequestStatus = z.enum([
  'queued',
  'running',
  'needs_approval',
  'done',
  'failed',
  'cancelled',
]);
export type DevOpsRequestStatus = z.infer<typeof DevOpsRequestStatus>;

/** A request in one of these is finished (a Retry reopens a failed or cancelled one). */
export const DEVOPS_REQUEST_TERMINAL = ['done', 'failed', 'cancelled'] as const;
/** Is this request status finished (done, failed or cancelled)? */
export const isDevopsRequestTerminal = (s: unknown): boolean =>
  typeof s === 'string' && (DEVOPS_REQUEST_TERMINAL as readonly string[]).includes(s);
/** A request in one of these can still be cancelled. */
export const DEVOPS_REQUEST_OPEN = ['queued', 'running', 'needs_approval'] as const;

/** Where a cancel or retry came from (`workstation` is the terminal deny, `devops` is the engineer itself). */
export const DevOpsCancelSource = z.enum([
  'card',
  'desk',
  'list',
  'approvals',
  'workstation',
  'devops',
  'ceo',
  'system',
]);
export type DevOpsCancelSource = z.infer<typeof DevOpsCancelSource>;

/** DevOps events (docs/ARCHITECTURE.md section 5.2, M3). Audience `org` of the workstation's owner. */
export const devopsEvents = [
  defineEvent(
    'DevOpsRequested',
    z.object({
      requestId: Id,
      workstationId: Id,
      devopsAgentId: Id,
      threadId: Id,
      requestedBy: DevOpsRequester,
      cardId: Id.optional(),
      summary: z.string().min(1).max(20000),
      /** A repository hygiene run (scheduled or started by the manager): the repositories it covers. */
      hygiene: HygieneSpecSchema.optional(),
      /** "Ask DevOps": where the request came from and what the user was looking at (additive). */
      origin: DevOpsRequestOrigin.optional(),
      context: DevOpsRequestContextSchema.optional(),
      /**
       * p3 card 4: the job this CEO request runs (`origin = 'ceo'` only): the earlier request's job with `aom ceo devops
       * --again <id>`, otherwise this request's own id. The runner keys its remembered yes on it instead of the wording.
       */
      jobRef: Id.optional(),
      /** The environment problem this request is about (`env:<workstation>:<target>:<signature>`), additive. */
      problemKey: z.string().max(500).optional(),
      /** GWP-597: a repair action the requester named for the card (DevOps runs it with `aom repair`), additive. */
      repair: RepairRequestSchema.optional(),
    }),
  ),
  /** A DevOps shift for the request was dispatched to the runner (creates the shift row). */
  defineEvent(
    'DevOpsShiftDispatched',
    z.object({
      requestId: Id,
      shiftId: Id,
      agentId: Id,
      workstationId: Id,
      /** Started ahead of the queued cards because the request waited too long (the workstation's reserved shift). */
      reserved: z.boolean().optional(),
    }),
  ),
  /** Additive: `changeId` makes the projection deterministic on replay. */
  defineEvent(
    'EnvironmentChanged',
    z.object({
      changeId: Id,
      requestId: Id.optional(),
      workstationId: Id,
      summary: z.string().min(1).max(20000),
      commands: z.array(z.string()).default([]),
    }),
  ),
  defineEvent(
    'DevOpsApprovalNeeded',
    z.object({
      requestId: Id,
      deskItemId: Id,
      action: z.string().min(1),
      reason: z.string().min(1),
      commands: z.array(z.string()).default([]),
      /** The DevOps engineer asked a question (answered through the escalation chain), not for an approval. */
      question: z.boolean().optional(),
      /** UAT 1.10.0 finding 3: blocked by this workstation switch; the request waits for it, not for an approval. */
      blockedBy: z.enum(['allowInstall', 'allowDocker', 'allowedPaths']).optional(),
      /** runner-authority-fixes T10 (R4-S2): with `allowedPaths`, the folder "Always allow" adds (absent: once only). */
      alwaysPath: z.string().max(4000).optional(),
      /** gate-fixes-1 F3: "Allow once" is not offered (only the switch helps); absent: it is. */
      onceOffered: z.literal(false).optional(),
    }),
  ),
  /** G-Q2: DevOps tries to resolve a card's rebase/merge conflict on a branch; the card waits on the request. */
  defineEvent(
    'ConflictAttemptStarted',
    z.object({
      cardId: Id,
      requestId: Id,
      attempt: z.number().int().positive(),
      source: z.enum(['rebase', 'finalize']),
    }),
  ),
  /**
   * G-Q8: one party of a two-party approval said yes (an Owner/Admin approved, or the workstation's own user agreed);
   * the request waits for the other. Not terminal.
   */
  defineEvent(
    'DevOpsApprovalAgreed',
    z.object({
      requestId: Id,
      deskItemId: Id,
      party: z.enum(['manager', 'workstation_user']),
      by: Id,
      /** runner-authority-fixes T10: this party chose "Always allow" (absent: once). */
      always: z.boolean().optional(),
    }),
  ),
  /** The approval was answered; `approved` re-queues the request with the approval attached. */
  defineEvent(
    'DevOpsApprovalResolved',
    z.object({
      requestId: Id,
      deskItemId: Id,
      resolution: z.enum(['approved', 'rejected']),
      /** Absent when the server approved by itself (`auto`). */
      resolvedBy: Id.optional(),
      /** The server approved it by itself (a merge-conflict resolution on a project that waives merge approval). */
      auto: z.boolean().optional(),
      note: z.string().optional(),
      /** Ada decided it because of the owner's involvement level (the level and the switch kind), not the owner. */
      involvement: z.object({ level: z.string(), kind: z.string() }).optional(),
    }),
  ),
  /**
   * A12.3: requests blocked by the same switch (and folder) share one Desk item. When the item's primary request is
   * answered, the item is handed over: this request now waits on the new item.
   */
  defineEvent('DevOpsApprovalItemMoved', z.object({ requestId: Id, deskItemId: Id })),
  /** The shift never started or was lost: back to the queue. */
  defineEvent('DevOpsRequestRequeued', z.object({ requestId: Id, reason: z.string() })),
  /**
   * Why a queued request waits ('shift_limit': next to start, its workstation is at its shift limit); null clears it.
   * Appended by the dispatcher only on a change.
   */
  defineEvent(
    'DevOpsRequestWaiting',
    z.object({ requestId: Id, reason: z.enum(['shift_limit']).nullable() }),
  ),
  /** A20: a DevOps shift was refused for a missing grant or box setup: the work of that (workstation, org, agent) waits. */
  defineEvent(
    'DevOpsWorkParked',
    z.object({
      parkId: Id,
      workstationId: Id,
      orgId: Id,
      agentId: Id,
      cause: z.string(),
      missing: z.string(),
      command: z.string().optional(),
      deskItemId: Id,
      nextProbeAt: z.iso.datetime(),
      shiftId: Id,
    }),
  ),
  /** A20: the backed-off probe of a park was dispatched; the next one is scheduled. */
  defineEvent(
    'DevOpsParkProbed',
    z.object({ parkId: Id, shiftId: Id, attempt: z.number().int(), nextProbeAt: z.iso.datetime() }),
  ),
  /** A20: the missing grant or box setup is back: the parked requests are offered again. */
  defineEvent(
    'DevOpsWorkResumed',
    z.object({
      parkId: Id,
      how: z.enum(['runner_state', 'shift_accepted', 'cause_changed']),
      resumed: z.number().int(),
    }),
  ),
  defineEvent(
    'DevOpsRequestCompleted',
    z.object({
      requestId: Id,
      status: z.enum(['done', 'failed']),
      summary: z.string(),
      /** A conflict request: what the runner did with the resolution (absent before GWP-164 and for other requests). */
      conflictMove: ConflictMoveSchema.optional(),
      /** GWP-562: refused for the workstation's DevOps runtime (absent on older events and for other failures). */
      refusal: DevOpsRuntimeRefusalSchema.optional(),
    }),
  ),
  /** The request was cancelled (in the web app, by the terminal deny, or closed as no longer needed). */
  defineEvent(
    'DevOpsRequestCancelled',
    z.object({
      requestId: Id,
      by: z.object({
        kind: z.enum(['user', 'workstation', 'system']),
        userId: Id.optional(),
        name: z.string().max(200),
      }),
      source: DevOpsCancelSource,
      /** A person's cancel leaves it out. */
      reason: z.enum(['no_longer_needed']).optional(),
      note: z.string().max(2000).optional(),
    }),
  ),
  /** A failed or cancelled request is run again: the same request, a new attempt. Approves nothing. */
  defineEvent(
    'DevOpsRequestRetried',
    z.object({
      requestId: Id,
      by: Id,
      byName: z.string().max(200),
      source: DevOpsCancelSource,
      attempt: z.number().int().min(2),
    }),
  ),
  /**
   * A request closed for its DevOps runtime is reopened once, by the system, when the engineer's runtime changes to
   * one that can do the work. The request keeps a marker, so it is never reopened this way again.
   */
  defineEvent(
    'DevOpsRequestReopened',
    z.object({
      requestId: Id,
      attempt: z.number().int().min(2),
      agentId: Id,
      /** The runtime that refused the request. */
      fromRuntime: z.string().min(1).max(60),
      /** The engineer's runtime now. */
      toRuntime: z.string().min(1).max(60),
    }),
  ),
  /** Ada closed a DevOps request she filed, with its outcome (owner's Card 71). */
  defineEvent(
    'DevOpsRequestClosed',
    z.object({
      requestId: Id,
      by: z.object({ kind: z.literal('agent'), id: Id, name: z.string().max(200) }),
      outcome: z.enum(DEVOPS_CLOSE_OUTCOMES),
      note: z.string().max(1000),
      supersededBy: Id.optional(),
    }),
  ),
  /** Ada asked the workstation to run a repair herself, on a ground the server measured (owner's Card 71). */
  defineEvent(
    'CeoRepairRequested',
    z.object({
      repairRef: Id,
      requestId: Id.optional(),
      cardId: Id,
      workstationId: Id,
      action: z.string().max(60),
      params: z.record(z.string(), z.unknown()),
      ground: z.enum(REPAIR_GROUNDS),
      why: z.string().max(500),
      by: z.object({ kind: z.literal('agent'), id: Id, name: z.string().max(200) }),
    }),
  ),
  /** The workstation's answer to one of Ada's repairs. */
  defineEvent(
    'CeoRepairFinished',
    z.object({
      repairRef: Id,
      requestId: Id.optional(),
      cardId: Id,
      repairId: z.string().max(80).optional(),
      decision: z.enum(REPAIR_DECISIONS),
      report: z.string().max(4000),
    }),
  ),
  defineEvent(
    'DevOpsAccessChanged',
    z.object({ workstationId: Id, access: DevOpsAccessSchema, changedBy: Id }),
  ),
] as const;
