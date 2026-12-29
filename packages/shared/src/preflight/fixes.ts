import { z } from 'zod';
import type { RunnerCommandFor } from '../security/runner-command.ts';
import type { PreflightCheck, PreflightFixId } from './index.ts';

/**
 * Who runs a fix:
 * - `runner`: the runner's own account (the runner command's `fix <id>`), no system prompt;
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

/**
 * What the person runs or does for a fix, as one plain command or sentence, with that computer's own runner command
 * (`cmd`). The terminal installer's `fix_hint` prints the same text for the manual fixes
 * (apps/server/test/installer-run-checks.test.ts compares them).
 */
export function preflightFixHints(cmd: RunnerCommandFor): Readonly<Record<PreflightFixId, string>> {
  return {
    'install-pdf-renderer': `run ${cmd('fix install-pdf-renderer')}`,
    'install-yt-dlp': `run ${cmd('fix install-yt-dlp')}`,
    'userns-bwrap': 'run sudo guildwise-admin fix userns-bwrap',
    'set-up-docker': 'run sudo guildwise-admin fix set-up-docker',
    'merge-check-unit': 'run sudo guildwise-admin fix merge-check-unit',
    'turn-on-windows-feature': 'open the Guildwise app and choose Fix',
    'install-wsl2': 'open the Guildwise app and choose Fix',
    'free-disk-space': `free some disk space, then run ${cmd('doctor')}`,
    'connect-code-hosting': `run ${cmd('connect github --terminal')}`,
    'add-ssh-key':
      "add this computer's SSH key to your code host, or connect it under Settings > Code hosting.",
    'sign-in-ai': `run ${cmd('connect ai --terminal')}`,
    'install-ai-runtime': `run ${cmd('connect ai --terminal')}`,
    'create-approval-passkey': 'create your approval passkey on the approvals page of this computer',
    'trust-approval-passkey': `run ${cmd('passkey trust')}`,
    'turn-on-virtualization': 'turn on virtualization in the computer firmware settings, then restart',
    'upgrade-to-wsl2': 'open the Guildwise app and choose Fix',
  };
}

/** The hint of one fix with that computer's runner command; undefined for an unknown fix id. */
export function fixHintOf(fixId: string, cmd: RunnerCommandFor): string | undefined {
  const hints: Readonly<Record<string, string>> = preflightFixHints(cmd);
  return Object.hasOwn(hints, fixId) ? hints[fixId] : undefined;
}

/**
 * The one command or sentence that fixes a record on this platform (the CLI doctor prints it under a Needs you line),
 * with that computer's runner command (`cmd`).
 */
export function fixCommandOf(
  fixId: string,
  platform: FixPlatform,
  cmd: RunnerCommandFor,
): string | undefined {
  const fix = PREFLIGHT_FIXES[fixId];
  if (!fix) return undefined;
  if (fix.runAs !== 'manual' && fix.platforms.includes(platform) && platform !== 'win32') {
    return fix.runAs === 'runner' ? cmd(`fix ${fixId}`) : `sudo guildwise-admin fix ${fixId}`;
  }
  return fixHintOf(fixId, cmd);
}

/**
 * The web page a fix is done on (relative to the server URL); `:computer` is the computer's id. The web Settings
 * buttons and the desktop app's Open button use the same table.
 */
export const PREFLIGHT_FIX_WEB_PATH: Readonly<Record<PreflightFixId, string>> = {
  'connect-code-hosting': '/settings/code',
  'add-ssh-key': '/settings/code',
  'sign-in-ai': '/settings/ai',
  'install-ai-runtime': '/settings/ai',
  'create-approval-passkey': '/settings/computers/:computer/approvals',
  'trust-approval-passkey': '/settings/computers/:computer/approvals',
  'free-disk-space': '/settings/computers#computer-:computer',
  'install-wsl2': '/settings/computers#computer-:computer',
  'upgrade-to-wsl2': '/settings/computers#computer-:computer',
  'turn-on-virtualization': '/settings/computers#computer-:computer',
  'turn-on-windows-feature': '/settings/computers#computer-:computer',
  'install-pdf-renderer': '/settings/computers#computer-:computer',
  'install-yt-dlp': '/settings/computers#computer-:computer',
  'userns-bwrap': '/settings/computers#computer-:computer',
  'set-up-docker': '/settings/computers#computer-:computer',
  'merge-check-unit': '/settings/computers#computer-:computer',
};

/** The web path of a fix for one computer; undefined for an unknown fix id. */
export function fixWebPathOf(fixId: string, computerId: string): string | undefined {
  const path = (PREFLIGHT_FIX_WEB_PATH as Readonly<Record<string, string>>)[fixId];
  return path?.replaceAll(':computer', computerId);
}

/** Ids a given account may run, in the order given; anything else is refused by the caller. */
export function fixIdsFor(runAs: FixRunAs, ids: readonly string[]): { allowed: string[]; refused: string[] } {
  const allowed: string[] = [];
  const refused: string[] = [];
  for (const id of ids) (PREFLIGHT_FIXES[id]?.runAs === runAs ? allowed : refused).push(id);
  return { allowed, refused };
}
