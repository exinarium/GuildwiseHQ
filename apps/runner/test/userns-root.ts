/**
 * The binary lookup (R3) walks every folder up to `/`, so tests that resolve a real binary depend on how the host's own
 * folders (/, /home, /usr/bin) look to this process. In a user namespace that does not map root (a bubblewrap sandbox
 * maps only the current user), every root-owned file shows the kernel's overflow uid instead. For tests only, that
 * overflow owner is read as root again, which is what it is on the host; nothing changes when root is mapped.
 *
 * Whether root is mapped is decided by what the kernel shows, not by /proc/self/uid_map: in a nested namespace the
 * map's "outside" column is relative to the parent namespace and does not say how host root looks from here.
 *
 * Use it from a test file:
 *   vi.mock('node:fs', async (importOriginal) =>
 *     (await import('./userns-root.ts')).overflowOwnerAsRoot(await importOriginal<typeof import('node:fs')>()));
 */

/**
 * Does root show as the overflow uid here? True when `/` is owned by the overflow uid while this process itself is
 * not running as that uid (so its own files do not carry the same owner).
 */
export function rootShownAsOverflow(
  rootOwner: number,
  overflow: number,
  ownUid: number | undefined,
): boolean {
  if (!Number.isFinite(overflow) || !Number.isFinite(rootOwner)) return false;
  if (ownUid !== undefined && ownUid === overflow) return false;
  return rootOwner === overflow;
}

type Fs = typeof import('node:fs');

/** `fs` with statSync/lstatSync reporting the overflow uid as 0 when root shows as the overflow uid; `fs` otherwise. */
export function overflowOwnerAsRoot(fs: Fs): Fs {
  let overflow = 65534;
  try {
    overflow = Number(fs.readFileSync('/proc/sys/kernel/overflowuid', 'utf8').trim());
  } catch {
    // keep the kernel default
  }
  let rootOwner: number;
  try {
    rootOwner = fs.statSync('/').uid;
  } catch {
    return fs;
  }
  if (!rootShownAsOverflow(rootOwner, overflow, process.geteuid?.())) return fs;
  const asRoot = <F extends (...a: never[]) => unknown>(f: F): F =>
    ((...a: Parameters<F>) => {
      const s = f(...a) as { uid?: unknown } | undefined;
      if (s && s.uid === overflow) s.uid = 0;
      return s;
    }) as F;
  const statSync = asRoot(fs.statSync);
  const lstatSync = asRoot(fs.lstatSync);
  return { ...fs, statSync, lstatSync, default: { ...fs, statSync, lstatSync } } as Fs;
}
