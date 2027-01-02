import { z } from 'zod';
import type { CompensationResult } from '../ceo/compensation.ts';
import { InvolvementKind, InvolvementLevel, SwitchValue } from '../ceo/involvement-schema.ts';
import { CeoPolicySchema } from '../ceo/policy.ts';
import { type CeoSettingsSchema, UpdateCeoSettingsRequestSchema } from '../ceo/settings.ts';
import { type CeoMemoryKind, CeoTaskStatus } from '../events/ceo.ts';
import type { CeoFullPowerState } from './ceo-front-door.ts';

/** The CEO page and its API (docs/design/ceo-agent-v2.md section 8). The Owner configures; Admins read. */

export const PauseCeoRequestSchema = z.object({ reason: z.string().trim().max(500).optional() });

export const UpdateCeoPolicyRequestSchema = z.object({
  policy: CeoPolicySchema,
  /** Delegating an owner-reserved matter needs this explicit confirmation. */
  confirmDelegation: z.boolean().optional(),
  note: z.string().max(500).optional(),
});
export type UpdateCeoPolicyRequest = z.infer<typeof UpdateCeoPolicyRequestSchema>;

/** The Owner's first answer to "How involved do you want to be?" (setup, GW2-07 1.1). */
export const ChooseFirstInvolvementRequestSchema = z.object({
  level: InvolvementLevel,
  /** Only the kinds that differ from the level's preset need be sent. */
  kinds: z.partialRecord(InvolvementKind, SwitchValue).optional(),
  goWithRecommendations: z.boolean().optional(),
});
export type ChooseFirstInvolvementRequest = z.infer<typeof ChooseFirstInvolvementRequestSchema>;
export const ChooseFirstInvolvementResponseSchema = z.object({
  applied: z.boolean(),
  level: InvolvementLevel,
});
export type ChooseFirstInvolvementResponse = z.infer<typeof ChooseFirstInvolvementResponseSchema>;

/** The reset confirms the delegations the defaults restore; `false` refuses them as a plain update would. */
export const ResetCeoPolicyRequestSchema = z.object({ confirmDelegation: z.boolean().optional() });
export type ResetCeoPolicyRequest = z.infer<typeof ResetCeoPolicyRequestSchema>;

export { UpdateCeoSettingsRequestSchema };

/** Loose on purpose: the server gives the plain-language error (empty, too long, control characters), not a schema 400. */
export const RenameCeoRequestSchema = z.object({ name: z.string().max(200) });
export type RenameCeoRequest = z.infer<typeof RenameCeoRequestSchema>;

export const MoveCeoRequestSchema = z.object({
  workstationId: z.uuid(),
  acknowledgeUnsandboxed: z.boolean().optional(),
});

export const CeoActionsQuerySchema = z.object({
  class: z.string().max(60).optional(),
  mode: z.enum(['decided', 'recommended', 'refused']).optional(),
  subject: z.string().max(100).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  before: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type CeoActionsQuery = z.infer<typeof CeoActionsQuerySchema>;

export const CeoIdParamsSchema = z.object({ id: z.uuid() });

export const CreateCeoMemoryRequestSchema = z.object({
  text: z.string().trim().min(1).max(1000),
  scope: z.string().max(100).default('org'),
});
export const PatchCeoMemoryRequestSchema = z.object({
  text: z.string().trim().min(1).max(1000).optional(),
  scope: z.string().max(100).optional(),
  confirm: z.boolean().optional(),
});

export const CreateCeoTaskRequestSchema = z.object({
  title: z.string().trim().min(1).max(300),
  request: z.string().max(4000).optional(),
  due: z.iso.datetime().optional(),
});
export const PatchCeoTaskRequestSchema = z.object({
  status: CeoTaskStatus.optional(),
  note: z.string().max(4000).optional(),
  title: z.string().trim().min(1).max(300).optional(),
});

// --------------------------------------------------------------------------------------------- responses

export type CeoState = 'none' | 'active' | 'paused' | 'offline' | 'disabled';

/** Where the CEO lives: `removed` when its computer was unlinked or retired (never shown as offline), `none` when it never
 * had one. `choices` counts the Owner's active computers that serve the organization (choose one, else add one). */
export interface CeoHomeDto {
  state: 'online' | 'offline' | 'removed' | 'none';
  removedName: string | null;
  choices: number;
}

export interface CeoStatusDto {
  /** The organization has (had) a CEO. */
  hired: boolean;
  state: CeoState;
  offlineReason: string | null;
  /** Absent from an older server. */
  home?: CeoHomeDto;
  isOwner: boolean;
  canPause: boolean;
  agent: {
    id: string;
    name: string;
    avatarSeed: string;
    avatarStyle: string;
    model: string;
    runtime: string;
    workstationId: string | null;
    workstationName: string | null;
  } | null;
  scores: Array<{ class: string; agreed: number; total: number }>;
  totals: { agreed: number; total: number };
  pendingWakes: number;
  /** Why the CEO has wakes but starts no shift (backoff until, hourly limit, runner not connected); null when nothing holds it back. */
  waiting: { text: string; until: string | null } | null;
  running: { since: string; purpose: string } | null;
  /** The last CEO shift that failed to run (rejected by the runner, lost, crashed) and why; null once a shift has worked since. */
  lastError: { at: string; outcome: string; message: string; failures: number } | null;
  openTasks: number;
  spend: { currency: string; todayMicros: number; monthMicros: number; orgMonthMicros: number };
  lastReportAt: string | null;
  policyVersion: number;
  /** Decisions undone in the last 7 days, of those decided. */
  undone7d: { undone: number; decided: number };
  /** Whether the CEO's turns with the Owner can run with full power on its workstation (`aom-runner ceo full-power on`). */
  fullPower: { state: CeoFullPowerState; workstationName: string | null };
  /** Repeated off-board jobs waiting for a decision (the report's "Things you keep asking me"). */
  openRepeats: number;
  /** The owner's workstations that could host the CEO (for the Workstations tab and the appoint dialog). */
  workstations: Array<{ id: string; name: string; online: boolean; capable: boolean; current: boolean }>;
}

export interface CeoSettingsDto {
  settings: z.infer<typeof CeoSettingsSchema>;
  canEdit: boolean;
}
export interface CeoPolicyDto {
  policy: z.infer<typeof CeoPolicySchema>;
  defaults: z.infer<typeof CeoPolicySchema>;
  canEdit: boolean;
}

export interface CeoActionDto {
  id: string;
  at: string;
  class: string;
  classLabel: string;
  action: string;
  mode: 'decided' | 'recommended' | 'refused';
  status: 'done' | 'recommended' | 'refused' | 'undone';
  subjectKind: string;
  subjectId: string;
  subjectLabel: string;
  reason: string;
  confidence: number;
  evidence: string[];
  policyVersion: number;
  verdictReason: string;
  cause: string | null;
  untrusted: boolean;
  undo: {
    available: boolean;
    kind: 'inverse' | 'compensating' | null;
    label: string | null;
    reason: string | null;
  };
  deskItemId: string | null;
  response: string | null;
  responseNote: string | null;
  responseChoice: string | null;
  undoneAt: string | null;
  acceptedFrom: string | null;
  /** The owner corrected this action (the rule he gave), or null. */
  correction: { id: string; rule: string; at: string } | null;
  /** The way back taken with the correction (a revert card, the previous release again, a new hire). */
  compensation?: CompensationResult | null;
  /** Set when the call was made inside an order turn: the Owner-authorized standing order it enforced. */
  order: { entryId: string; title: string | null } | null;
}
export interface CeoActionsResponse {
  actions: CeoActionDto[];
  next: string | null;
}

export interface CeoMemoryDtoApi {
  id: string;
  kind: z.infer<typeof CeoMemoryKind>;
  scope: string;
  source: string;
  sourceRef: string;
  confidence: number;
  status: string;
  observations: number;
  class: string | null;
  text: string;
  quote: string;
  createdAt: string;
  lastConfirmedAt: string | null;
}

export interface CeoTaskDtoApi {
  id: string;
  title: string;
  request: string;
  status: z.infer<typeof CeoTaskStatus>;
  threadId: string | null;
  dueAt: string | null;
  watch: Array<{ kind: string; id: string }>;
  notes: Array<{ at: string; by: string; note: string }>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
}

export const CeoChatResponseSchema = z.object({ threadId: z.uuid() });
export const CeoUndoResponseSchema = z.object({
  kind: z.enum(['inverse', 'compensating']),
  message: z.string(),
});
