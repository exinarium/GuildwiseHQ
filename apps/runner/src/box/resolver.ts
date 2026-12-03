import { readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve as resolvePath, sep } from 'node:path';

export const under = (p: string, dir: string): boolean => p === dir || p.startsWith(dir + sep);

export interface ResolverMount {
  /** The real resolver file to bind read-only at the same path. */
  bind?: string;
  /** Why name resolution cannot work: `<resolvConf> <why>` (each caller adds its own prefix). */
  problem?: string;
}

/**
 * What name resolution needs in a sandbox that hides system paths. On systemd-resolved hosts `/etc/resolv.conf` links
 * into `/run/systemd/resolve/`, which is hidden, so the link dangles and every lookup fails. When the file resolves
 * to a regular file under a hidden system path, exactly that file is bound read-only (never its folder, which holds
 * resolved's sockets; never a file under the runner's root, home secrets or `/run/user`). A missing or dangling config
 * gives a problem and no bind.
 *
 * `visible`: for a box built from an empty root, the roots it binds; a target outside all of them is hidden like one
 * under `systemMasked`.
 */
export function resolverMount(
  resolvConf: string,
  systemMasked: readonly string[],
  otherMasked: readonly string[],
  visible?: readonly string[],
): ResolverMount {
  const unavailable = (why: string): ResolverMount => ({ problem: `${resolvConf} ${why}` });
  const hiddenDir = (p: string): string | undefined =>
    systemMasked.find((m) => under(p, m)) ??
    (visible && !visible.some((v) => under(p, v)) ? dirname(p) : undefined);
  let real: string;
  try {
    real = realpathSync(resolvConf);
  } catch {
    try {
      const target = resolvePath(dirname(resolvConf), readlinkSync(resolvConf));
      const masked = hiddenDir(target);
      return unavailable(
        masked !== undefined
          ? `points into masked ${masked} and the target is missing`
          : `points at ${target}, which does not exist`,
      );
    } catch {
      return unavailable('does not exist');
    }
  }
  if (otherMasked.some((m) => under(real, m))) return unavailable(`points into a masked path (${real})`);
  const dir = hiddenDir(real);
  if (!dir) return {}; // a plain file or a link into the visible filesystem: nothing to do
  try {
    if (!statSync(real).isFile()) return unavailable(`points into masked ${dir} and is not a regular file`);
  } catch {
    return unavailable(`points into masked ${dir} and cannot be read`);
  }
  return { bind: real };
}
