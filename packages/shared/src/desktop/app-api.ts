import { z } from 'zod';
import { PairingLinkRefusalSchema, PairingLinkTokenSchema } from '../api/desktop-link.ts';
import { ResolvedFixSchema } from '../preflight/fixes.ts';
import { PreflightReportSchema } from '../preflight/index.ts';

/**
 * The runner's loopback app API (`/app/v1/…`), used by the desktop app on the same computer. It binds 127.0.0.1 only and
 * needs the bearer token from the app link file; nothing it returns is secret.
 */
export const APP_API_VERSION = 1;
export const APP_API_PREFIX = '/app/v1';
/** The ports the app API may use. */
export const APP_API_PORT_MIN = 47700;
export const APP_API_PORT_MAX = 47799;

export const AppStatusSchema = z.object({
  version: z.string().max(40),
  instance: z.string().max(60).nullable(),
  runnerUser: z.string().max(64),
  paired: z.boolean(),
  computerName: z.string().max(120),
  organizations: z
    .array(
      z.object({
        name: z.string().max(200),
        connected: z.boolean(),
        /** The server's address and this computer's id there: the app's Open buttons (older runners: absent). */
        server: z.string().max(500).optional(),
        computerId: z.string().max(100).optional(),
      }),
    )
    .max(50),
});
export type AppStatus = z.infer<typeof AppStatusSchema>;

export const AppChecksSchema = z.object({
  report: PreflightReportSchema,
  fixes: z.record(z.string(), ResolvedFixSchema),
});
export type AppChecks = z.infer<typeof AppChecksSchema>;

const FIX_ID = z
  .string()
  .max(60)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const FixRequestSchema = z.object({ ids: z.array(FIX_ID).min(1).max(30) });
export type FixRequest = z.infer<typeof FixRequestSchema>;

export const FixResultSchema = z.object({ id: FIX_ID, ok: z.boolean(), detail: z.string().max(600) });
export type FixResult = z.infer<typeof FixResultSchema>;

export const FixJobSchema = z.object({
  jobId: z.string().max(60),
  state: z.enum(['running', 'done']),
  results: z.array(FixResultSchema),
});
export type FixJob = z.infer<typeof FixJobSchema>;

/** Pairing with the typed code. */
export const PairRequestSchema = z.object({
  server: z.string().url().max(500),
  code: z.string().min(4).max(20),
  name: z.string().max(120).optional(),
});
export type PairRequest = z.infer<typeof PairRequestSchema>;

/** Pairing with a desktop download link's one-time token. */
export const LinkPairRequestSchema = z.object({
  server: z.string().url().max(500),
  linkToken: PairingLinkTokenSchema,
  name: z.string().max(120).optional(),
});
export type LinkPairRequest = z.infer<typeof LinkPairRequestSchema>;

/**
 * What `POST /app/v1/pair` accepts: a code or a link token, exactly one (checked by the runner; no refine, so the object
 * stays extendable).
 */
export const AppPairRequestSchema = z.object({
  server: z.string().url().max(500),
  code: z.string().min(4).max(20).optional(),
  linkToken: PairingLinkTokenSchema.optional(),
  name: z.string().max(120).optional(),
});
export type AppPairRequest = z.infer<typeof AppPairRequestSchema>;

export const PAIR_ERRORS = [
  'pairing_link_refused',
  'relink_refused',
  'signed_runner_required',
  'pairing_failed',
] as const;
export const PairResultSchema = z.object({
  ok: z.boolean(),
  detail: z.string().max(600),
  /** Why it failed (absent from older runners). */
  error: z.enum(PAIR_ERRORS).optional(),
  /** With `pairing_link_refused`: used, expired or unknown. */
  reason: PairingLinkRefusalSchema.optional(),
});
export type PairResult = z.infer<typeof PairResultSchema>;

/**
 * `POST /app/v1/passkey`: the runner (its own account) starts the registration of this computer's approval passkey and
 * answers with the record id and the link to open in the browser on this computer (http://localhost:PORT/#passkey-new=…).
 */
export const PasskeyStartRequestSchema = z.object({ name: z.string().max(120).optional() });
export type PasskeyStartRequest = z.infer<typeof PasskeyStartRequestSchema>;

export const PASSKEY_REGISTRATION_ID = /^[A-Za-z0-9_-]{16,64}$/;

export const PasskeyStartSchema = z.object({
  id: z.string().regex(PASSKEY_REGISTRATION_ID),
  url: z.string().max(400),
});
export type PasskeyStart = z.infer<typeof PasskeyStartSchema>;

/** `GET /app/v1/passkey/<id>`: where it stands (the same states as `approvals passkey add --json`). */
export const PasskeyRegistrationSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('waiting') }),
  z.object({ state: z.literal('opened') }),
  z.object({ state: z.literal('done'), name: z.string().max(120), credentialId: z.string().max(20) }),
  z.object({ state: z.literal('failed'), reason: z.string().max(40) }),
]);
export type PasskeyRegistration = z.infer<typeof PasskeyRegistrationSchema>;

/** The runner's own copy (runner user, 0600): only the token's hash. */
export const AppLinkRunnerFileSchema = z.object({
  version: z.literal(1),
  tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
  operator: z.string().max(64),
  port: z.number().int().min(APP_API_PORT_MIN).max(APP_API_PORT_MAX),
  createdAt: z.string().max(40),
});
export type AppLinkRunnerFile = z.infer<typeof AppLinkRunnerFileSchema>;

/** The person's copy (their account, 0600): what the desktop app reads. */
export const AppLinkFileSchema = z.object({
  version: z.literal(1),
  port: z.number().int().min(APP_API_PORT_MIN).max(APP_API_PORT_MAX),
  token: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  instance: z.string().max(60).nullable(),
});
export type AppLinkFile = z.infer<typeof AppLinkFileSchema>;
