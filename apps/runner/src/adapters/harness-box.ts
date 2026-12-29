import { probeMacScopedBox } from '../box/macos-launch.ts';
import { probeHarnessSandbox } from './harness-session.ts';

/** Which box the whole Gemini CLI / opencode process runs in on a platform: bubblewrap (Linux), Seatbelt (macOS), none. */
export type HarnessBoxKind = 'bwrap' | 'seatbelt';

export const harnessBoxFor = (platform: NodeJS.Platform): HarnessBoxKind | null =>
  platform === 'linux' ? 'bwrap' : platform === 'darwin' ? 'seatbelt' : null;

/** Can the whole-CLI box start here: the bubblewrap self-test on Linux, the Seatbelt probe on macOS, refused elsewhere. */
export function probeHarnessBox(platform: NodeJS.Platform = process.platform): {
  ok: boolean;
  reason: string;
} {
  if (platform === 'darwin') {
    const r = probeMacScopedBox(platform);
    return r.ok
      ? {
          ok: true,
          reason: 'a private space the Guildwise app manages (Seatbelt, `sandbox-exec`) with an egress proxy',
        }
      : {
          ok: false,
          reason: `the Guildwise app's private space on macOS (Seatbelt) cannot start here (${r.reason})`,
        };
  }
  return probeHarnessSandbox(platform);
}
