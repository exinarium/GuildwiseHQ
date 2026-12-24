import { z } from 'zod';
import type { PreflightCheck } from './index.ts';

/**
 * Who runs a fix:
 * - `runner`: the runner's own account (`guildwise-runner fix <id>`), no system prompt;
 * - `admin`: root, through `guildwise-admin fix <id>` behind one system prompt for the whole batch;
 * - `manual`: the person does it (no Fix button).
 */
export const FIX_RUN_AS = ['runner', 'admin', 'manual'] as const;
export type FixRunAs = (typeof FIX_RUN_AS)[number];

/** `wsl` is the runner inside WSL on a Windows computer; `win32` is the Windows side. */
export const FIX_PLATFORMS = ['linux', 'darwin', 'wsl', 'win32'] as const;
export type FixPlatform = (typeof FIX_PLATFORMS)[number];

export const PreflightFixSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  runAs: z.enum(FIX_RUN_AS),
  platforms: z.array(z.enum(FIX_PLATFORMS)).min(1),
});
export type PreflightFix = z.infer<typeof PreflightFixSchema>;

const ALL: FixPlatform[] = ['linux', 'darwin', 'wsl', 'win32'];
const manual = (id: string): PreflightFix => ({ id, runAs: 'manual', platforms: ALL });

/**
 * The one fix registry: the desktop app, the terminal installer and the runner read it. Ids are a contract: never rename
 * one once shipped. A fix stays `manual` until the work that implements it lands.
 */
export const PREFLIGHT_FIXES: Readonly<Record<string, PreflightFix>> = {
  'install-pdf-renderer': {
    id: 'install-pdf-renderer',
    runAs: 'runner',
    platforms: ['linux', 'darwin', 'wsl'],
  },
  'install-yt-dlp': { id: 'install-yt-dlp', runAs: 'runner', platforms: ['linux', 'darwin', 'wsl'] },
  'userns-bwrap': { id: 'userns-bwrap', runAs: 'admin', platforms: ['linux'] },
  'set-up-docker': { id: 'set-up-docker', runAs: 'admin', platforms: ['linux', 'darwin'] },
  'merge-check-unit': { id: 'merge-check-unit', runAs: 'admin', platforms: ['linux'] },
  'turn-on-windows-feature': { id: 'turn-on-windows-feature', runAs: 'admin', platforms: ['win32'] },
  'install-wsl2': { id: 'install-wsl2', runAs: 'admin', platforms: ['win32'] },
  'free-disk-space': manual('free-disk-space'),
  'connect-code-hosting': manual('connect-code-hosting'),
  'add-ssh-key': manual('add-ssh-key'),
  'sign-in-ai': manual('sign-in-ai'),
  'install-ai-runtime': manual('install-ai-runtime'),
  'create-approval-passkey': manual('create-approval-passkey'),
  'trust-approval-passkey': manual('trust-approval-passkey'),
  'turn-on-virtualization': manual('turn-on-virtualization'),
  'upgrade-to-wsl2': manual('upgrade-to-wsl2'),
};

export const ResolvedFixSchema = z.object({
  runAs: z.enum(FIX_RUN_AS),
  available: z.boolean(),
});
export type ResolvedFix = z.infer<typeof ResolvedFixSchema>;

/** The fix a record offers on this platform; `available` only when someone other than the person can run it here. */
export function resolveFix(fixId: string, platform: FixPlatform): ResolvedFix | undefined {
  const fix = PREFLIGHT_FIXES[fixId];
  if (!fix) return undefined;
  return { runAs: fix.runAs, available: fix.runAs !== 'manual' && fix.platforms.includes(platform) };
}

/** Every fix the records name, resolved for this platform (unknown ids are left out). */
export function resolveFixes(
  checks: readonly PreflightCheck[],
  platform: FixPlatform,
): Record<string, ResolvedFix> {
  const out: Record<string, ResolvedFix> = {};
  for (const check of checks) {
    if (!check.fixId || out[check.fixId]) continue;
    const resolved = resolveFix(check.fixId, platform);
    if (resolved) out[check.fixId] = resolved;
  }
  return out;
}

/** Ids a given account may run, in the order given; anything else is refused by the caller. */
export function fixIdsFor(runAs: FixRunAs, ids: readonly string[]): { allowed: string[]; refused: string[] } {
  const allowed: string[] = [];
  const refused: string[] = [];
  for (const id of ids) (PREFLIGHT_FIXES[id]?.runAs === runAs ? allowed : refused).push(id);
  return { allowed, refused };
}
