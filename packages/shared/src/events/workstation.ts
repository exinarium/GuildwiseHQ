import { z } from 'zod';
import { WorkstationModelOverrideSchema } from '../models/workstation-override.ts';
import { PasskeyAlgSchema, WorkstationReleaseSchema } from '../security/index.ts';
import { OfficeReasonSchema, WorkstationModeSchema } from '../setup/office.ts';
import { defineEvent, Id } from './define.ts';

/** Who unlinked a workstation (`WorkstationUnlinked.by`). */
export const WorkstationUnlinkedBySchema = z.enum(['owner', 'admin', 'signed_required', 'uninstall']);
export type WorkstationUnlinkedBy = z.infer<typeof WorkstationUnlinkedBySchema>;

export const workstationEvents = [
  defineEvent(
    'WorkstationPaired',
    z.object({
      workstationId: Id,
      userId: Id,
      name: z.string().min(1),
      platform: z.string().nullable(),
      hostname: z.string().nullable(),
      runnerVersion: z.string().nullable(),
      tokenHash: z.string().min(1),
      /** The simulated workstation of this simulation organization (hosted by the server); absent for real ones. */
      simulationOrgId: Id.optional(),
      /** 1.10.0: the runner release the server verified at pairing (R21, R27); absent on older events and simulations. */
      release: WorkstationReleaseSchema.optional(),
      /** Office work only: paired from a Windows PC that cannot run the Linux feature. Absent on older events = full. */
      mode: WorkstationModeSchema.optional(),
      officeReason: OfficeReasonSchema.optional(),
    }),
  ),
  /** The runner's hello changed what the workstation is: office work only, or full again after setup was rerun. */
  defineEvent(
    'WorkstationModeChanged',
    z.object({
      workstationId: Id,
      mode: WorkstationModeSchema,
      officeReason: OfficeReasonSchema.optional(),
    }),
  ),
  /** The owner set how many shifts this workstation runs at once: a number, `unlimited`, or null (the runner's own value). */
  defineEvent(
    'WorkstationShiftLimitSet',
    z.object({
      workstationId: Id,
      limit: z.union([z.number().int().min(1).max(10_000), z.literal('unlimited')]).nullable(),
      changedBy: Id,
    }),
  ),
  /** The owner set the low-disk limits of this workstation in GB (null: not chosen, the runner's config or the default). */
  defineEvent(
    'WorkstationDiskLimitsSet',
    z.object({
      workstationId: Id,
      warnGb: z.number().positive().max(10_000).nullable(),
      stopGb: z.number().min(1).max(10_000).nullable(),
      changedBy: Id,
    }),
  ),
  /** The owner ran every agent of this workstation on one backend and model (null: switched off). Agents never change. */
  defineEvent(
    'WorkstationModelOverrideSet',
    z.object({
      workstationId: Id,
      override: WorkstationModelOverrideSchema.nullable(),
      changedBy: Id,
      source: z.enum(['settings', 'installer']).optional(),
      /** The installer request this applied (installer only; a repeat is ignored). */
      requestId: z.string().max(64).optional(),
    }),
  ),
  /** The owner set how many shifts run at once on one local model endpoint of this workstation, and its window entered by hand. */
  defineEvent(
    'WorkstationEndpointSettingsSet',
    z.object({
      workstationId: Id,
      endpoint: z.string().min(3).max(130),
      maxShifts: z.number().int().min(1).max(16),
      contextTokens: z.number().int().min(1024).max(100_000_000).nullable(),
      changedBy: Id,
    }),
  ),
  /** The owner allows (or stops allowing) projects they are not a member of to use their named accounts on this workstation. */
  defineEvent(
    'WorkstationAccountSharingSet',
    z.object({ workstationId: Id, allow: z.boolean(), changedBy: Id }),
  ),
  /** The computer's owner chose the AI plan of an account whose plan the computer cannot read (null: forgotten). */
  defineEvent(
    'WorkstationAiPlanChosen',
    z.object({
      workstationId: Id,
      scope: z.enum(['claude-code', 'codex', 'gemini']),
      account: z.string().max(32),
      planId: z.string().max(60).nullable(),
      changedBy: Id,
      /** Set when a new sign-in or token cleared a plan chosen by hand. */
      reason: z.enum(['new_sign_in']).optional(),
    }),
  ),
  defineEvent('WorkstationRenamed', z.object({ workstationId: Id, name: z.string().min(1) })),
  /**
   * `signed_required`: unlinked by the signed-runner sweep (R21) because it has no valid signed-release proof.
   * `uninstall`: the computer left itself when its runner was uninstalled (the signed leave socket).
   */
  defineEvent('WorkstationUnlinked', z.object({ workstationId: Id, by: WorkstationUnlinkedBySchema })),
  /** An Owner or Admin retired a workstation and handed its agents over (the audit of the retirement, one per organization). */
  defineEvent(
    'WorkstationRetired',
    z.object({
      workstationId: Id,
      orgId: Id,
      by: Id,
      handover: z.enum(['move', 'needs_rehome', 'none']),
      targetWorkstationId: Id.nullable(),
      movedAgentIds: z.array(Id),
      needsRehomeAgentIds: z.array(Id),
      /** True when this retirement also unpaired the machine. */
      unlinked: z.boolean(),
    }),
  ),
  defineEvent('WorkstationConnected', z.object({ workstationId: Id, runnerVersion: z.string().optional() })),
  /** A runner's git report changed which code hosts are signed in (drives live refresh; no projection). Facts only. */
  defineEvent(
    'WorkstationGitConnectionsChanged',
    z.object({
      workstationId: Id,
      connections: z.array(z.object({ provider: z.string(), host: z.string(), state: z.string() })),
    }),
  ),
  /** A runner re-probe changed a runtime's availability or sandbox state (drives live refresh; no projection). */
  defineEvent(
    'WorkstationRuntimesChanged',
    z.object({
      workstationId: Id,
      runtimes: z.array(
        z.object({
          id: z.string(),
          available: z.boolean(),
          sandbox: z.string().optional(),
          auth: z.string().optional(),
          usage: z.string().optional(),
          limitedUntil: z.string().optional(),
          /** Claude Code accounts (main and additional); absent from older runners. */
          accounts: z
            .array(
              z.object({
                key: z.string(),
                login: z.string(),
                usage: z.string(),
                limitedUntil: z.string().optional(),
              }),
            )
            .optional(),
        }),
      ),
    }),
  ),
  defineEvent('WorkstationDisconnected', z.object({ workstationId: Id })),
  defineEvent('WorkstationTokenRotated', z.object({ workstationId: Id, tokenHash: z.string().min(1) })),
  // Integrations audit (docs/design/integrations-page.md D7): who did what, never a token, field value, URL or code.
  defineEvent(
    'WorkstationIntegrationConnected',
    z.object({
      workstationId: Id,
      kind: z.string().max(40),
      instance: z.string().max(200),
      method: z.string().max(40).optional(),
      account: z.string().max(200).optional(),
      by: Id,
    }),
  ),
  defineEvent(
    'WorkstationIntegrationRemoved',
    z.object({ workstationId: Id, kind: z.string().max(40), instance: z.string().max(200), by: Id }),
  ),
  defineEvent(
    'WorkstationIntegrationSignInStarted',
    z.object({
      workstationId: Id,
      kind: z.string().max(40),
      instance: z.string().max(200),
      method: z.string().max(40),
      by: Id,
    }),
  ),
  /**
   * Which organizations this workstation works for (R9, F4). Rows come only from these events, never from membership:
   * pairing serves the orgs the user owns (`owner_org`), accept opt-in (`accept`), the "Works for" switch (`works_for`), a
   * hire onto one's own workstation (`hire`), and the data migration for existing pairs (`existing`).
   */
  defineEvent(
    'WorkstationOrgServingSet',
    z.object({
      workstationId: Id,
      orgId: Id,
      serving: z.boolean(),
      by: Id.nullable(),
      reason: z.enum(['owner_org', 'accept', 'works_for', 'hire', 'existing']),
    }),
  ),
  /**
   * A passkey registered for approvals on this workstation (R22). The server verified the WebAuthn registration; the
   * runner trusts it only after a local `guildwise-runner passkey trust`. `publicKey` is SPKI, base64.
   */
  defineEvent(
    'WorkstationPasskeyAdded',
    z.object({
      workstationId: Id,
      passkeyId: Id,
      credentialId: z.string().min(1).max(1024),
      publicKey: z.string().min(1).max(4096),
      alg: PasskeyAlgSchema,
      name: z.string().min(1).max(80),
      by: Id,
    }),
  ),
  defineEvent('WorkstationPasskeyRemoved', z.object({ workstationId: Id, passkeyId: Id, by: Id })),
  /** A passkey approved a Desk item: its sign count moves up (a counter that does not rise is refused next time). */
  defineEvent(
    'WorkstationPasskeyUsed',
    z.object({ workstationId: Id, passkeyId: Id, signCount: z.number().int().min(1) }),
  ),
] as const;
