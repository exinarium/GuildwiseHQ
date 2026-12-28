import { z } from 'zod';

/**
 * Preflight checks as data (`guildwise-runner doctor --json`). One record per check; the setup screens, the desktop app and
 * the Settings health page read the same list. The ids, fix ids and states are a contract: never rename one once shipped.
 */
/** The states every runner, server, installer script and desktop app has always known. */
export const PREFLIGHT_STATES_V1 = ['ok', 'running', 'needs_you', 'failed', 'waiting'] as const;
export type PreflightStateV1 = (typeof PREFLIGHT_STATES_V1)[number];
/**
 * `optional`: switched off, not installed, not available here or nothing yet (Docker off, no projects yet): shown as
 * "Off", never a problem and never counted. `warning`: a real problem with no one-click fix: shown, never "Needs you",
 * never a failure. Both go only to readers that said they know them (see `v1Report`).
 */
export const PREFLIGHT_STATES = [...PREFLIGHT_STATES_V1, 'optional', 'warning'] as const;
export const PreflightStateSchema = z.enum(PREFLIGHT_STATES);
export type PreflightState = z.infer<typeof PreflightStateSchema>;

const KNOWN_STATES: ReadonlySet<string> = new Set(PREFLIGHT_STATES);

/** A state string this build does not know (from a newer runner) reads as `optional`: shown, never a problem. */
export const readState = (v: unknown): unknown =>
  typeof v === 'string' && !KNOWN_STATES.has(v) ? 'optional' : v;

/**
 * The lenient read of a state: an unknown string becomes `optional`. A codec, not a preprocess: the server writes its
 * responses through zod's encode, which a one-way transform cannot do; encoding a known state leaves it as it is.
 */
export const PreflightStateReadSchema = z.codec(z.string(), PreflightStateSchema, {
  decode: (v) => readState(v) as PreflightState,
  encode: (v) => v,
});

/** For a reader that only knows the v1 states: `optional` reads as ok, `warning` as needs_you (what they showed before). */
export function v1StateOf(state: PreflightState): PreflightStateV1 {
  if (state === 'optional') return 'ok';
  if (state === 'warning') return 'needs_you';
  return state;
}

/** Nothing to do: ok, or switched off / not set up. */
export const isQuietState = (state: string): boolean => state === 'ok' || state === 'optional';

/** `<check-id>` or `<check-id>:<instance>`; both parts kebab-case. */
export const PREFLIGHT_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?::[a-z0-9]+(?:-[a-z0-9]+)*)?$/;
const FIX_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const PreflightCheckSchema = z.object({
  id: z.string().max(120).regex(PREFLIGHT_ID_RE),
  title: z.string().min(1).max(80),
  /** One or two plain sentences: no stack traces, no secrets, no file contents. */
  detail: z.string().max(600),
  state: PreflightStateReadSchema,
  /** The fix the UI can offer; absent when there is none. */
  fixId: z.string().max(60).regex(FIX_ID_RE).optional(),
});
export type PreflightCheck = z.infer<typeof PreflightCheckSchema>;

export const PREFLIGHT_REPORT_VERSION = 1;
export const PreflightReportSchema = z.object({
  version: z.literal(PREFLIGHT_REPORT_VERSION),
  checks: z.array(PreflightCheckSchema).max(500),
});
export type PreflightReport = z.infer<typeof PreflightReportSchema>;

/** The report as a v1 reader (an older server, installer script or desktop app) can parse it. */
export function v1Report<R extends { checks: readonly PreflightCheck[] }>(report: R): R {
  return { ...report, checks: report.checks.map((c) => ({ ...c, state: v1StateOf(c.state) })) };
}

/** The stable check ids (the part before `:` of a record id). */
export const PREFLIGHT_CHECK_IDS = [
  'node',
  'git',
  'config',
  'upload-scanner',
  'pdf-renderer',
  'pdf-renderer-old-folder',
  'server-connection',
  'claude-cli',
  'sandbox',
  'sandbox-windows-steps',
  'test-service',
  'test-services',
  'handoff-check',
  'handoff-check-socat',
  'test-service-shm',
  'docker-cli',
  'pinned-fetch',
  'yt-dlp',
  'yt-dlp-unused',
  'pnpm',
  'docker-daemon',
  'devops-box',
  'merge-check',
  'docker-server-stack',
  'sealing-key',
  'repos',
  'repo-broken',
  'server-ca',
  'server-health',
  'pairing-config',
  'pairing-server',
  'free-disk',
  'git-host-sign-in',
  'ai-runtime-sign-in',
  'approval-passkey',
  'virtualization',
] as const;
export type PreflightCheckId = (typeof PREFLIGHT_CHECK_IDS)[number];

/** The stable fix ids a record may name. */
export const PREFLIGHT_FIX_IDS = [
  'install-pdf-renderer',
  'install-wsl2',
  'install-yt-dlp',
  'free-disk-space',
  'connect-code-hosting',
  'add-ssh-key',
  'sign-in-ai',
  'install-ai-runtime',
  'create-approval-passkey',
  'trust-approval-passkey',
  'turn-on-virtualization',
  'turn-on-windows-feature',
  'upgrade-to-wsl2',
  'userns-bwrap',
  'set-up-docker',
  'merge-check-unit',
] as const;
export type PreflightFixId = (typeof PREFLIGHT_FIX_IDS)[number];
