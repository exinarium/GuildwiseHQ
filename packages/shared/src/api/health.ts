import { z } from 'zod';
import { PreflightCheckSchema } from '../preflight/index.ts';
import { IsoTime } from './common.ts';

/**
 * Settings "Is everything working?": `GET /api/org/health` (every computer that works for the organization, with the last
 * preflight records it reported) and `POST /api/org/health/check` ("Check again").
 */
export const HealthCheckStateSchema = z.enum(['idle', 'checking', 'timed_out']);
export type HealthCheckState = z.infer<typeof HealthCheckStateSchema>;

export const HealthWaitingSchema = z.object({
  agents: z.array(z.object({ id: z.uuid(), name: z.string() })),
  cards: z.array(z.object({ ref: z.string(), title: z.string(), projectName: z.string() })),
  places: z.array(
    z.object({
      placeId: z.uuid(),
      placeName: z.string(),
      projectId: z.uuid(),
      /** For the link to the project's environments page (`/p/<key>/environments`). */
      projectKey: z.string(),
      projectName: z.string(),
      production: z.boolean(),
      environments: z.array(z.object({ env: z.string(), label: z.string() })),
    }),
  ),
});
export type HealthWaiting = z.infer<typeof HealthWaitingSchema>;

export const HealthComputerSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  platform: z.string().nullable(),
  /** The caller's own computer. */
  mine: z.boolean(),
  /** The caller may act on it (their own computer, or an Owner or Admin of the organization). */
  canManage: z.boolean(),
  ownerName: z.string(),
  /** A cloud computer (Codespaces or a VPS); null for an ordinary computer. */
  cloudKind: z.enum(['codespaces', 'vps']).nullable(),
  /**
   * How the Guildwise app is installed there, from the command it reported when it last connected (`runnerInstallOf`);
   * null or absent: not known (it never reported one, or it is an older version).
   */
  install: z
    .object({ kind: z.enum(['system', 'own', 'wsl']), instance: z.string().nullable() })
    .nullable()
    .optional(),
  connected: z.boolean(),
  lastSeenAt: IsoTime.nullable(),
  /** When the computer was linked (paired); absent from an older server. */
  pairedAt: IsoTime.nullable().optional(),
  runnerVersion: z.string().nullable(),
  /** null: no report yet. */
  preflight: z
    .object({
      checkedAt: IsoTime,
      checks: z.array(PreflightCheckSchema),
      /** The "Check again" request this report (or an earlier one) answered; null: none, or an older runner. */
      answersRequestId: z.uuid().nullable().optional(),
    })
    .nullable(),
  /** `unsupported`: the runner on it predates the preflight report; `unknown`: it never connected. */
  preflightSupport: z.enum(['yes', 'unsupported', 'unknown']),
  check: z.object({
    state: HealthCheckStateSchema,
    requestedAt: IsoTime.nullable(),
    /** The id of the last "Check again"; null for a runner without `preflight-request:1`. */
    requestId: z.uuid().nullable().optional(),
  }),
  /** When the next check report is due (may be past: overdue). null: not connected, or its runner cannot report. */
  checksExpectedAt: IsoTime.nullable().optional(),
  agentsWorking: z.number().int(),
  agentCount: z.number().int(),
  /** The work that waits for it; only for a computer that is offline. */
  waiting: HealthWaitingSchema.nullable(),
});
export type HealthComputer = z.infer<typeof HealthComputerSchema>;

export const OrgHealthResponseSchema = z.object({
  computers: z.array(HealthComputerSchema),
  /** The caller's devices that get approvals (push subscriptions); a server fact, not a preflight check. */
  devices: z.object({ phones: z.number().int(), watches: z.number().int() }),
});
export type OrgHealthResponse = z.infer<typeof OrgHealthResponseSchema>;

export const OrgHealthCheckResponseSchema = z.object({
  requested: z.number().int(),
  skipped: z.number().int(),
});
export type OrgHealthCheckResponse = z.infer<typeof OrgHealthCheckResponseSchema>;
