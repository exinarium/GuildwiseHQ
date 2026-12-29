import { FREE_DISK_FAIL_BYTES, FREE_DISK_WARN_BYTES } from '../../health/disk.ts';
import { type Evaluated, single } from '../types.ts';

export const FREE_DISK_TITLE = 'Disk space';

const amount = (n: number): string =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`;

/** Free space on the volume of the runner's data directory. */
export function freeDiskCheck(free: () => number): Evaluated {
  const ev = (state: 'ok' | 'needs_you' | 'failed' | 'waiting', detail: string, fix?: boolean) =>
    single('free-disk', FREE_DISK_TITLE, 'disk space', state, detail, fix ? 'free-disk-space' : undefined);
  let n: number;
  try {
    n = free();
  } catch {
    return ev('waiting', 'The free space could not be measured.');
  }
  const head = `${amount(n)} free on the drive that holds the Guildwise app's data.`;
  if (n < FREE_DISK_FAIL_BYTES)
    return ev('failed', `${head} No agent can start until at least 1 GB is free.`, true);
  if (n < FREE_DISK_WARN_BYTES)
    return ev('needs_you', `${head} Free some space; projects need about 10 GB.`, true);
  return ev('ok', head);
}
