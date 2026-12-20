/**
 * The binary lookup (R3) walks every folder up to `/`, so tests that resolve a real binary depend on how the host's own
 * folders (/, /home, /usr/bin) look to this process. In a user namespace that does not map root (a bubblewrap sandbox
 * maps only the current user), every root-owned file shows the kernel's overflow uid instead. For tests only, that
 * overflow owner is read as root again, which is what it is on the host; nothing changes when root is mapped.
 *
 * Use it from a test file:
 *   vi.mock('node:fs', async (importOriginal) =>
 *     (await import('./userns-root.ts')).overflowOwnerAsRoot(await importOriginal<typeof import('node:fs')>()));
 */

/** Does this uid_map leave host root (uid 0 outside) unmapped? */
export function rootUnmapped(uidMap: string): boolean {
  const rows = uidMap
    .split('\n')
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 3 && r.every(Number.isFinite));
  if (!rows.length) return false;
  return !rows.some(([, outside = 0, count = 0]) => outside <= 0 && 0 < outside + count);
}

type Fs = typeof import('node:fs');

/** `fs` with statSync/lstatSync reporting the overflow uid as 0 when root is unmapped; `fs` itself otherwise. */
export function overflowOwnerAsRoot(fs: Fs): Fs {
  const read = (p: string): string | null => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  };
  const map = read('/proc/self/uid_map');
  const overflow = Number(read('/proc/sys/kernel/overflowuid') ?? '65534');
  if (map === null || !rootUnmapped(map) || !Number.isFinite(overflow)) return fs;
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
