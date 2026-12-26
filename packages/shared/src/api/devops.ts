import { z } from 'zod';
import {
  DevOpsCancelSource,
  DevOpsRequestContextSchema,
  DevOpsRequester,
  DevOpsRequestOrigin,
  DevOpsRequestStatus,
} from '../events/devops.ts';
import { BaWaitSchema } from './board.ts';
import { IsoTime } from './common.ts';

export const DevOpsRequestDtoSchema = z.object({
  id: z.uuid(),
  workstationId: z.uuid(),
  workstationName: z.string(),
  devopsAgentId: z.uuid(),
  devopsAgentName: z.string(),
  threadId: z.uuid(),
  requestedBy: DevOpsRequester,
  cardId: z.uuid().nullable(),
  cardRef: z.string().nullable(),
  summary: z.string(),
  status: DevOpsRequestStatus,
  /** Set while `needs_approval` (and kept for the record after it was answered). */
  approval: z
    .object({
      deskItemId: z.uuid(),
      action: z.string(),
      reason: z.string(),
      commands: z.array(z.string()),
      resolution: z.enum(['approved', 'rejected', 'cancelled']).nullable(),
      /** G-Q8: two-party approval on a member's workstation. Optional so older rows still parse. */
      managerApproved: z.boolean().optional(),
      workstationUserAgreed: z.boolean().optional(),
    })
    .nullable(),
  resultSummary: z.string().nullable(),
  createdAt: IsoTime,
  updatedAt: IsoTime,
  /** Which attempt this is (a Retry runs the same request again as attempt 2, 3 ...). */
  attempt: z.number().int().min(1).optional(),
  cancelled: z
    .object({
      byName: z.string(),
      at: IsoTime,
      source: DevOpsCancelSource,
      reason: z.string().nullable(),
    })
    .nullable()
    .optional(),
  /** Ada closed the request she filed, with its outcome (owner's Card 71). */
  closedByAda: z
    .object({
      at: IsoTime,
      outcome: z.enum(['fixed', 'not_fixed', 'superseded', 'not_needed']),
      note: z.string(),
      byName: z.string(),
    })
    .nullable()
    .optional(),
  /** Repairs Ada ran herself for this request, with the ground the server measured. */
  repairs: z
    .array(
      z.object({
        ref: z.string(),
        at: IsoTime,
        action: z.string(),
        ground: z.enum(['stuck', 'offline', 'devops_problem']),
        why: z.string(),
        decision: z.enum(['done', 'nothing_to_do', 'refused', 'failed_rolled_back', 'failed']).optional(),
        report: z.string().optional(),
      }),
    )
    .optional(),
  /** The runner reports this request as held for a local yes right now. */
  held: z.boolean().optional(),
  /** Queued and next to start, but its workstation is at its shift limit, and since when. Absent otherwise. */
  wait: BaWaitSchema.optional(),
  /** What the viewer may do (computed by the server from the status and the viewer's rights). */
  actions: z
    .object({ cancel: z.boolean(), retry: z.boolean(), retryBlocked: z.string().nullable() })
    .optional(),
});
export type DevOpsRequestDto = z.infer<typeof DevOpsRequestDtoSchema>;
export const DevOpsRequestsResponseSchema = z.object({ requests: z.array(DevOpsRequestDtoSchema) });

export const DevOpsThreadMessageSchema = z.object({
  id: z.uuid(),
  authorKind: z.enum(['user', 'agent', 'system']),
  authorName: z.string(),
  kind: z.string(),
  body: z.string(),
  data: z.record(z.string(), z.unknown()),
  createdAt: IsoTime,
});
export const EnvironmentChangeDtoSchema = z.object({
  id: z.uuid(),
  summary: z.string(),
  commands: z.array(z.string()),
  createdAt: IsoTime,
});
export const DevOpsRequestDetailSchema = z.object({
  request: DevOpsRequestDtoSchema,
  messages: z.array(DevOpsThreadMessageSchema),
  changes: z.array(EnvironmentChangeDtoSchema),
});
export type DevOpsRequestDetail = z.infer<typeof DevOpsRequestDetailSchema>;

/** `POST /api/devops/requests`. */
export const CreateDevOpsRequestSchema = z.object({
  workstationId: z.uuid(),
  summary: z.string().min(1).max(20000),
  cardId: z.uuid().optional(),
  origin: DevOpsRequestOrigin.optional(),
  context: DevOpsRequestContextSchema.optional(),
});
export type CreateDevOpsRequest = z.infer<typeof CreateDevOpsRequestSchema>;

export const DevOpsRequestsQuerySchema = z.object({
  workstationId: z.uuid().optional(),
  status: DevOpsRequestStatus.optional(),
  cardId: z.uuid().optional(),
});

/** `PATCH /api/workstations/:id/devops-access`. */
// Explicit optional fields: `DevOpsAccessSchema.partial()` would still fill the defaults and reset what was not sent.
export const PatchDevOpsAccessRequestSchema = z.object({
  allowInstall: z.boolean().optional(),
  allowDocker: z.boolean().optional(),
  allowedPaths: z.array(z.string()).optional(),
  /** Removed in 1.10.0: `true` answers 400 `sudo_removed`. */
  sudo: z.boolean().optional(),
});
export type PatchDevOpsAccessRequest = z.infer<typeof PatchDevOpsAccessRequestSchema>;

/** `POST /api/devops/requests/:id/resolve` (also what the M2 desk resolve calls for `subkind: 'devops'`). */
export const ResolveDevOpsApprovalRequestSchema = z.object({
  resolution: z.enum(['approved', 'rejected']),
  note: z.string().max(2000).optional(),
  /**
   * runner-authority-fixes T10: for a request blocked by a switch, `once` allows the exact command for this request and
   * `always` also turns the switch on for the workstation (for paths: adds the folder shown). Absent: once.
   */
  scope: z.enum(['once', 'always']).optional(),
});
export type ResolveDevOpsApprovalRequest = z.infer<typeof ResolveDevOpsApprovalRequestSchema>;

/** `POST /api/devops/requests/:id/cancel`. */
export const CancelDevOpsRequestSchema = z.object({
  source: z.enum(['card', 'desk', 'list', 'approvals']),
  note: z.string().max(2000).optional(),
});
export type CancelDevOpsRequest = z.infer<typeof CancelDevOpsRequestSchema>;

/** `POST /api/devops/requests/:id/retry`. */
export const RetryDevOpsRequestSchema = z.object({
  source: z.enum(['card', 'desk', 'list', 'approvals']),
});
export type RetryDevOpsRequest = z.infer<typeof RetryDevOpsRequestSchema>;

export const DevOpsRequestActionResponseSchema = z.object({
  request: DevOpsRequestDtoSchema,
  /** False when the request was already finished (a second cancel is a no-op, not an error). */
  changed: z.boolean(),
  message: z.string(),
});
export type DevOpsRequestActionResponse = z.infer<typeof DevOpsRequestActionResponseSchema>;
