import { type ChildProcess, spawn as nodeSpawn, spawnSync } from 'node:child_process';

/**
 * The host GPU mutex: the image model and a video render never hold the GPU (VRAM) at the same time, across every
 * process on the host that points at the same lock file.
 *
 * It uses the kernel's flock(2) through the flock(1) utility (util-linux). Two files:
 * - `<lock>`: an exclusive flock means "owns the GPU";
 * - `<lock>.video`: every video user holds a shared flock on it from the moment it starts waiting until it releases
 *   the GPU, so the image side can see "a video wants the GPU" from any process.
 *
 * Videos always win: the image side only takes the GPU without waiting, and never while a video waits or holds it.
 * The kernel frees a lock when its holder dies, so a stale lock is impossible.
 */

export type GpuHolder = 'video' | 'image';

export interface GpuHold {
  readonly holder: GpuHolder;
  release(): Promise<void>;
}

export interface GpuMutex {
  /** Video: raise the intent flag (the image side yields), then wait for the GPU. Abortable. */
  acquireVideo(o?: { signal?: AbortSignal; onWaiting?: () => void }): Promise<GpuHold>;
  /** Image: non-blocking. Null while a video waits or holds, or the GPU is taken. Never queues ahead of a video. */
  tryAcquireImage(): Promise<GpuHold | null>;
  /** True while any process on this host waits for or holds the GPU for a video. */
  videoWanted(): Promise<boolean>;
  /** Fast path inside one process: called when acquireVideo starts. Returns an unsubscribe. */
  onVideoWanted(cb: () => void): () => void;
}

/** The flock tool is missing: the image side refuses to start; the video side renders without the lock. */
export class GpuLockUnavailable extends Error {
  constructor(reason: string) {
    super(`GPU lock unavailable: ${reason}`);
    this.name = 'GpuLockUnavailable';
  }
}

const abortError = () =>
  Object.assign(new Error('aborted while waiting for the GPU'), { name: 'AbortError' });

/** Exit code flock(1) uses for "busy" (passed with --conflict-exit-code, so it never mixes with other errors). */
const BUSY_EXIT = 75;
/** How long a lock holder gets to leave after its stdin closed, before it is killed. */
const RELEASE_GRACE_MS = 3_000;

type Spawn = typeof nodeSpawn;

/** One flock(1) child that holds a lock until its stdin closes. */
class FlockHold {
  private readonly gone: Promise<void>;
  constructor(private readonly child: ChildProcess) {
    this.gone = new Promise((r) => {
      if (child.exitCode !== null || child.signalCode !== null) r();
      else child.once('exit', () => r());
    });
  }
  async release(): Promise<void> {
    this.child.stdin?.end();
    const t = setTimeout(() => this.child.kill('SIGKILL'), RELEASE_GRACE_MS);
    try {
      await this.gone;
    } finally {
      clearTimeout(t);
    }
  }
}

/**
 * Takes `file` with flock(1). Resolves with the hold once flock printed `held`, or null when `block` is false and the
 * lock is busy. Rejects on an abort or when flock fails.
 */
function flockHold(
  spawn: Spawn,
  flockBin: string,
  file: string,
  mode: 'shared' | 'exclusive',
  block: boolean,
  signal?: AbortSignal,
): Promise<FlockHold | null> {
  if (signal?.aborted) return Promise.reject(abortError());
  const args = [
    // the lock stays with the flock process alone (not its shell), so killing flock always frees it
    '--close',
    `--${mode}`,
    ...(block ? [] : ['--nonblock', '--conflict-exit-code', String(BUSY_EXIT)]),
    file,
    'sh',
    '-c',
    'echo held; exec cat >/dev/null',
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(flockBin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false;
    let out = '';
    let err = '';
    const onAbort = () => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin?.on('error', () => {});
    child.stderr?.on('data', (c: Buffer) => {
      err = (err + c.toString()).slice(-500);
    });
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString();
      if (!settled && out.includes('held')) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(new FlockHold(child));
      }
    });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(new GpuLockUnavailable(e.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (!block && code === BUSY_EXIT) resolve(null);
      else reject(new Error(`flock exited ${code}: ${err.trim()}`));
    });
  });
}

/** The host mutex on `lockFile` (and `<lockFile>.video`). Throws GpuLockUnavailable when flock cannot run. */
export function hostGpuMutex(o: {
  lockFile: string;
  flockBin?: string;
  spawn?: Spawn;
  log: (l: string) => void;
}): GpuMutex {
  const flockBin = o.flockBin ?? 'flock';
  const spawn = o.spawn ?? nodeSpawn;
  if (!o.spawn) {
    const probe = spawnSync(flockBin, ['--version'], { stdio: 'ignore' });
    if (probe.error || probe.status !== 0)
      throw new GpuLockUnavailable(
        `${flockBin} cannot run (${probe.error?.message ?? `exit ${probe.status}`})`,
      );
  }
  const intentFile = `${o.lockFile}.video`;
  const listeners = new Set<() => void>();

  const videoWanted = async (): Promise<boolean> => {
    const h = await flockHold(spawn, flockBin, intentFile, 'exclusive', false);
    if (!h) return true;
    await h.release();
    return false;
  };

  return {
    async acquireVideo(a = {}) {
      const intent = await flockHold(spawn, flockBin, intentFile, 'shared', true, a.signal);
      if (!intent) throw new Error('flock returned no hold');
      for (const cb of listeners) cb();
      try {
        let gpu = await flockHold(spawn, flockBin, o.lockFile, 'exclusive', false, a.signal);
        if (!gpu) {
          a.onWaiting?.();
          gpu = await flockHold(spawn, flockBin, o.lockFile, 'exclusive', true, a.signal);
        }
        if (!gpu) throw new Error('flock returned no hold');
        const held = gpu;
        let released = false;
        return {
          holder: 'video',
          async release() {
            if (released) return;
            released = true;
            // the GPU first, then the intent: the image side never sees a free intent with a held GPU
            await held.release();
            await intent.release();
          },
        };
      } catch (e) {
        await intent.release();
        throw e;
      }
    },
    async tryAcquireImage() {
      if (await videoWanted()) return null;
      const gpu = await flockHold(spawn, flockBin, o.lockFile, 'exclusive', false);
      if (!gpu) return null;
      // a video may have raised its flag in between: it wins
      if (await videoWanted()) {
        await gpu.release();
        return null;
      }
      let released = false;
      return {
        holder: 'image',
        async release() {
          if (released) return;
          released = true;
          await gpu.release();
        },
      };
    },
    videoWanted,
    onVideoWanted(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

/** The same semantics in memory: tests, and a worker with no host lock configured (video behaves as before). */
export function memoryGpuMutex(): GpuMutex {
  let owner: GpuHolder | null = null;
  let intents = 0;
  const waiters: Array<() => void> = [];
  const listeners = new Set<() => void>();
  const wake = () => {
    if (owner) return;
    waiters.shift()?.();
  };
  return {
    async acquireVideo(a = {}) {
      if (a.signal?.aborted) throw abortError();
      intents++;
      for (const cb of listeners) cb();
      if (owner) {
        a.onWaiting?.();
        try {
          await new Promise<void>((resolve, reject) => {
            const go = () => {
              a.signal?.removeEventListener('abort', onAbort);
              resolve();
            };
            const onAbort = () => {
              const i = waiters.indexOf(go);
              if (i >= 0) waiters.splice(i, 1);
              reject(abortError());
            };
            a.signal?.addEventListener('abort', onAbort, { once: true });
            waiters.push(go);
          });
        } catch (e) {
          intents--;
          throw e;
        }
      }
      owner = 'video';
      let released = false;
      return {
        holder: 'video',
        async release() {
          if (released) return;
          released = true;
          owner = null;
          intents--;
          wake();
        },
      };
    },
    async tryAcquireImage() {
      if (owner || intents > 0) return null;
      owner = 'image';
      let released = false;
      return {
        holder: 'image',
        async release() {
          if (released) return;
          released = true;
          owner = null;
          wake();
        },
      };
    },
    async videoWanted() {
      return intents > 0;
    },
    onVideoWanted(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}
