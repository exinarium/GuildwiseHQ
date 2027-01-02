import { existsSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import {
  type AppChecks,
  type AppLinkRunnerFile,
  AppLinkRunnerFileSchema,
  type AppStatus,
  type FixPlatform,
  type FixResult,
  type LinkPairRequest,
  type PairRequest,
  type PairResult,
  type PasskeyRegistration,
  type PasskeyStart,
  resolveFixes,
} from '@aom/shared';
import { type AppApiDeps, startAppApi } from './server.ts';

/** The runner's copy of the app link, written by `guildwise-admin app-link` inside a batch the person approved. */
export const APP_LINK_FILE = 'app-link.json';

/** Null when there is no link (no desktop app on this computer) or the file is not valid. */
export function readRunnerLink(root: string): AppLinkRunnerFile | null {
  const file = join(root, APP_LINK_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = AppLinkRunnerFileSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function readOsRelease(): string | null {
  try {
    return readFileSync('/proc/sys/kernel/osrelease', 'utf8').trim();
  } catch {
    return null;
  }
}

/** The fix platform of this runner (`wsl` inside WSL on a Windows computer). */
export function fixPlatformOf(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  osRelease: string | null,
): FixPlatform {
  if (platform === 'linux' && (!!env.WSL_DISTRO_NAME || /microsoft/i.test(osRelease ?? ''))) return 'wsl';
  if (platform === 'darwin' || platform === 'win32') return platform;
  return 'linux';
}

export interface AppApiFromLinkDeps {
  root: string;
  platform: FixPlatform;
  status(): AppStatus | Promise<AppStatus>;
  /** A2's evaluation, in process. */
  report(): Promise<AppChecks['report']>;
  fix(ids: string[]): Promise<FixResult[]>;
  pair(req: PairRequest): Promise<PairResult>;
  pairLink?(req: LinkPairRequest): Promise<PairResult>;
  passkeyStart?(name: string | undefined): PasskeyStart | Promise<PasskeyStart>;
  passkeyState?(id: string): PasskeyRegistration | Promise<PasskeyRegistration>;
  safety?: AppApiDeps['safety'];
  safetyChoose?: AppApiDeps['safetyChoose'];
  involvement?: AppApiDeps['involvement'];
  involvementChoose?: AppApiDeps['involvementChoose'];
  devopsOfferChoose?: AppApiDeps['devopsOfferChoose'];
  log: (line: string) => void;
}

/** Starts the app API when an app link exists; resolves undefined otherwise (or when the port is taken). */
export async function startAppApiFromLink(d: AppApiFromLinkDeps): Promise<Server | undefined> {
  const link = readRunnerLink(d.root);
  if (!link) return undefined;
  try {
    return await startAppApi({
      port: link.port,
      tokenSha256: link.tokenSha256,
      status: d.status,
      checks: async () => {
        const report = await d.report();
        return { report, fixes: resolveFixes(report.checks, d.platform) };
      },
      fix: d.fix,
      pair: d.pair,
      ...(d.pairLink ? { pairLink: d.pairLink } : {}),
      ...(d.passkeyStart ? { passkeyStart: d.passkeyStart } : {}),
      ...(d.passkeyState ? { passkeyState: d.passkeyState } : {}),
      ...(d.safety ? { safety: d.safety } : {}),
      ...(d.safetyChoose ? { safetyChoose: d.safetyChoose } : {}),
      ...(d.involvement ? { involvement: d.involvement } : {}),
      ...(d.involvementChoose ? { involvementChoose: d.involvementChoose } : {}),
      ...(d.devopsOfferChoose ? { devopsOfferChoose: d.devopsOfferChoose } : {}),
      log: d.log,
    });
  } catch (err) {
    d.log(`app API not started: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
