import type { RunnerCliInfo, WorkstationDto } from '@aom/shared';
import { runnerCommandHelp, runnerCommandString } from '../components/workstations/RunnerCommand.tsx';

/** Offline this long and the card says so plainly (UAT 1.10.0 finding 4: a runner offline all day looked like a grey dot). */
export const OFFLINE_NOTICE_MS = 5 * 60_000;

/** The plain offline line of a workstation card, or null while connected or only briefly offline. */
export function offlineNotice(
  w: Pick<WorkstationDto, 'connected' | 'lastSeenAt'> & { localAuthority?: RunnerCliInfo | null | undefined },
  now: number = Date.now(),
): string | null {
  if (w.connected) return null;
  if (!w.lastSeenAt) return null;
  const ms = now - Date.parse(w.lastSeenAt);
  if (!(ms >= OFFLINE_NOTICE_MS)) return null;
  const mins = Math.floor(ms / 60_000);
  const span =
    mins < 120
      ? `${mins} minutes`
      : mins < 48 * 60
        ? `${Math.floor(mins / 60)} hours`
        : `${Math.floor(mins / 1440)} days`;
  return `Not connected for ${span}. The runner on this computer is not reaching the server, so nothing runs here. On the computer, run \`${runnerCommandString(w, 'doctor')}\` to see why; restarting the computer also restarts the Guildwise app.${runnerCommandHelp(w)}`;
}
