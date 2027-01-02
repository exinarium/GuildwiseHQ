import { z } from 'zod';
import { PREFLIGHT_ID_RE, PREFLIGHT_STATES, readState } from '../preflight/index.ts';
import { OfficeReasonSchema } from '../setup/office.ts';
import { IsoTime } from './common.ts';

/**
 * The "Add a workstation" wizard.
 * `POST /api/workstations/installers` makes a wizard session: a fresh one-time pairing code and short-lived script links.
 */
export const InstallerOsSchema = z.enum(['linux', 'macos', 'windows']);
export type InstallerOs = z.infer<typeof InstallerOsSchema>;

export const CreateInstallerRequestSchema = z.object({
  os: InstallerOsSchema,
  /** Suggested workstation name; empty: the machine's host name. */
  name: z.string().trim().max(80).optional(),
});
export type CreateInstallerRequest = z.infer<typeof CreateInstallerRequestSchema>;

export const InstallerReleaseSchema = z.object({
  version: z.string(),
  sha256: z.string(),
  size: z.number().int().nonnegative(),
});
export type InstallerRelease = z.infer<typeof InstallerReleaseSchema>;

export const InstallerSessionSchema = z.object({
  id: z.uuid(),
  os: InstallerOsSchema,
  expiresAt: IsoTime,
  /** The command to paste: `curl ... | bash` or `irm ... | iex`. The URL in it works for 30 minutes. */
  oneLiner: z.string(),
  /** The script as a download (same short-lived link, with `?download=1`). */
  downloadUrl: z.string(),
  fileName: z.string(),
  release: InstallerReleaseSchema.nullable(),
});
export type InstallerSession = z.infer<typeof InstallerSessionSchema>;

/**
 * start: the step began; ok: done; warn: done with a warning; fail: failed (the install may go on); info: a note;
 * done: the summary; needs_you: the script stopped to ask the person at the PC (for example the Linux feature cannot run
 * there); waiting: the step waits for something outside the installer (detail: what, limitSeconds: the longest it
 * waits); skipped: the step did not happen (S pressed, a time limit, no keyboard, GitHub did not answer; detail: why);
 * off: the person switched the step off with a flag (for example --docker none).
 */
export const InstallerStepStatusSchema = z.enum([
  'start',
  'ok',
  'warn',
  'fail',
  'info',
  'done',
  'needs_you',
  'waiting',
  'skipped',
  'off',
]);
export type InstallerStepStatus = z.infer<typeof InstallerStepStatusSchema>;

/**
 * The state of one computer check while the terminal installer runs: the A2 preflight states plus `fixed` (it failed,
 * the installer ran its fix and the re-run passed).
 */
export const InstallerCheckStateSchema = z.enum([...PREFLIGHT_STATES, 'fixed']);
export type InstallerCheckState = z.infer<typeof InstallerCheckStateSchema>;

/** The lenient read of a check state: one this build does not know reads as `optional` (shown, never a problem). */
const InstallerCheckStateReadSchema = z.codec(z.string(), InstallerCheckStateSchema, {
  decode: (v) => (v === 'fixed' ? v : readState(v)) as InstallerCheckState,
  encode: (v) => v,
});

/** One check result the installer reports (a `doctor --lines` record). No sign-in code, link or token ever goes in it. */
export const InstallerCheckReportSchema = z.object({
  id: z.string().max(120).regex(PREFLIGHT_ID_RE),
  state: InstallerCheckStateReadSchema,
  title: z.string().trim().max(80).optional(),
  fixId: z.string().max(60).optional(),
});
export type InstallerCheckReport = z.infer<typeof InstallerCheckReportSchema>;

/** How long a wait lasts at most, in whole seconds (one day at most). */
export const InstallerLimitSecondsSchema = z.number().int().positive().max(86_400);

/** `POST /install/:token/progress` (unauthenticated; the token is the credential). Sent by the install scripts. */
export const InstallerProgressRequestSchema = z.object({
  step: z.string().trim().min(1).max(80),
  status: InstallerStepStatusSchema,
  detail: z.string().max(400).optional(),
  /** With `needs_you` on the `linux-feature` step: why this PC cannot run the Linux feature (older servers ignore it). */
  reason: OfficeReasonSchema.optional(),
  /** A computer check result (terminal installer with a runner that has `doctor --lines`; older scripts omit it). */
  check: InstallerCheckReportSchema.optional(),
  /** With `waiting`: the longest the installer waits, in seconds (older scripts omit it). */
  limitSeconds: InstallerLimitSecondsSchema.optional(),
});
export type InstallerProgressRequest = z.infer<typeof InstallerProgressRequestSchema>;

const ModelField = z.string().trim().max(80).optional();

/**
 * `POST /desktop/progress` (Bearer: the download link's `gwpl_` token, never spent): what Windows setup in the desktop
 * app found. A needed restart is `step:'linux-feature', status:'needs_you', restart:true`; virtualization off carries the
 * computer's maker and model so the server can send the matching guide to the person's phone, once per setup. When
 * setup goes on again (check again passes, the resume after sign-in, the build starts) the app sends `status:'info'`.
 */
export const DesktopProgressRequestSchema = z.object({
  /** Only the Linux-feature step: the app never reports pairing, the summary or the end (those stay the runner's). */
  step: z.literal('linux-feature'),
  /** needs_you: a problem screen or the restart; info: setup goes on again (the download page's notice goes away). */
  status: z.enum(['needs_you', 'info']),
  detail: z.string().max(400).optional(),
  reason: OfficeReasonSchema.optional(),
  restart: z.literal(true).optional(),
  maker: ModelField,
  model: ModelField,
  modelName: ModelField,
  cpuVendor: ModelField,
});
export type DesktopProgressRequest = z.infer<typeof DesktopProgressRequestSchema>;

export const DesktopProgressResponseSchema = z.object({ ok: z.literal(true), guideSent: z.boolean() });
export type DesktopProgressResponse = z.infer<typeof DesktopProgressResponseSchema>;

export const InstallerStepSchema = z.object({
  step: z.string(),
  status: InstallerStepStatusSchema,
  detail: z.string(),
  reason: OfficeReasonSchema.optional(),
  /** Windows needs the one restart (desktop app setup). */
  restart: z.boolean().optional(),
  /** The computer's model, with virtualization off (desktop app setup): the web page names it. */
  model: z.string().optional(),
  /** With `waiting`: the longest the installer waits, in seconds. */
  limitSeconds: InstallerLimitSecondsSchema.optional(),
  at: IsoTime,
});
export type InstallerStep = z.infer<typeof InstallerStepSchema>;

/** One line of the computer check list on the install page. */
export const InstallerCheckSchema = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string(),
  state: InstallerCheckStateReadSchema,
  fixId: z.string().optional(),
  at: IsoTime,
});
export type InstallerCheck = z.infer<typeof InstallerCheckSchema>;

/**
 * waiting: nothing yet; running: the script started; paired: the runner paired; checking: doctor results are coming in;
 * done: the script finished (`result`); expired: the links ran out before the install started.
 */
export const InstallerStateSchema = z.enum(['waiting', 'running', 'paired', 'checking', 'done', 'expired']);
export type InstallerState = z.infer<typeof InstallerStateSchema>;

export const InstallerStatusSchema = z.object({
  id: z.uuid(),
  os: InstallerOsSchema,
  state: InstallerStateSchema,
  /** `success` or `failed` once the script finished. */
  result: z.enum(['success', 'failed']).nullable(),
  expiresAt: IsoTime,
  workstationId: z.uuid().nullable(),
  workstationName: z.string().nullable(),
  /** What the script reported, in order (not the doctor lines). */
  steps: z.array(InstallerStepSchema),
  /** `aom-runner doctor` lines, as they came in. */
  doctor: z.array(InstallerStepSchema),
  /** Absent from older servers. `script`: the terminal installer; `desktop`: a desktop app download that pairs by its link. */
  channel: z.enum(['script', 'desktop']).optional(),
  /** When the desktop app was downloaded through the link (desktop only). */
  downloadedAt: IsoTime.nullable().optional(),
  /** The workstation this session paired is connected right now. */
  workstationConnected: z.boolean().optional(),
  /**
   * The computer checks (the same list the desktop app shows), the latest result per check id in the order the runner
   * reported them. Empty until the installer runs them; absent from older servers.
   */
  checks: z.array(InstallerCheckSchema).optional(),
});
export type InstallerStatus = z.infer<typeof InstallerStatusSchema>;

/** `GET /api/runner/release` (public): the runner download the server offers. */
export const RunnerReleaseResponseSchema = InstallerReleaseSchema.extend({
  url: z.string(),
  /** A super admin paused runner auto-updates: runners that see `true` keep the version they have. */
  autoUpdatePaused: z.boolean().default(false),
});
export type RunnerReleaseResponse = z.infer<typeof RunnerReleaseResponseSchema>;

/** `GET/PUT /api/platform/runner-updates` (super admin): the kill switch for runner auto-updates. */
export const RunnerUpdateSettingsSchema = z.object({
  paused: z.boolean(),
  updatedAt: z.iso.datetime().nullable(),
  /** The runner version this server offers (null: none published). */
  latestVersion: z.string().nullable(),
  /** The desktop app this server offers: its version, whether it comes from the signed manifest, and why not. */
  desktop: z
    .object({ latestVersion: z.string().nullable(), verified: z.boolean(), reason: z.string().nullable() })
    .optional(),
});
export type RunnerUpdateSettings = z.infer<typeof RunnerUpdateSettingsSchema>;
export const SetRunnerUpdateSettingsRequestSchema = z.object({ paused: z.boolean() });

/**
 * `GET /api/workstations/signed-runners` (signed in, R21): whether this server accepts only signed runners (the "Add a
 * workstation" page then warns that an old runner is refused and removed), and the caller's workstations that were
 * unpaired because they ran an unsigned or outdated runner and are not reinstalled yet ("Reinstall required").
 */
export const SignedRunnersStatusSchema = z.object({
  requireSignedRunners: z.boolean(),
  /** The oldest runner version (the runner's own 0.1.x numbering) this server lets pair while the setting is on. */
  minRunner: z.string(),
  /** The product release that user text names ("Guildwise 1.10.0"): runners from before it are refused. */
  since: z.string(),
  reinstallRequired: z.array(
    z.object({ id: z.uuid(), name: z.string(), hostname: z.string(), unlinkedAt: IsoTime }),
  ),
});
export type SignedRunnersStatus = z.infer<typeof SignedRunnersStatusSchema>;
