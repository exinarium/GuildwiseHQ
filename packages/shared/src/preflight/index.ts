import { z } from 'zod';

/**
 * Preflight checks as data (`guildwise-runner doctor --json`). One record per check; the setup screens, the desktop app and
 * the Settings health page read the same list. The ids, fix ids and states are a contract: never rename one once shipped.
 */
export const PREFLIGHT_STATES = ['ok', 'running', 'needs_you', 'failed', 'waiting'] as const;
export const PreflightStateSchema = z.enum(PREFLIGHT_STATES);
export type PreflightState = z.infer<typeof PreflightStateSchema>;

/** `<check-id>` or `<check-id>:<instance>`; both parts kebab-case. */
export const PREFLIGHT_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?::[a-z0-9]+(?:-[a-z0-9]+)*)?$/;
const FIX_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const PreflightCheckSchema = z.object({
  id: z.string().max(120).regex(PREFLIGHT_ID_RE),
  title: z.string().min(1).max(80),
  /** One or two plain sentences: no stack traces, no secrets, no file contents. */
  detail: z.string().max(600),
  state: PreflightStateSchema,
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
