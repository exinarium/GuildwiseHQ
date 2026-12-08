import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { assetPath } from './assets.ts';
import type { GpuHold, GpuMutex } from './gpu-mutex.ts';
import { IMAGE_MODEL } from './image-weights.ts';
import { isolatedArgv, isolatedEnv, isolatedEnvBase, JAIL_EXIT, jailReason } from './net-isolation.ts';

/**
 * The local image model on the worker host. One Python process (`image-gen.py --serve`, under the network jail) holds
 * the model; it speaks JSON lines like the Kokoro session. Ending the process is the unload: it is the only reliable way
 * to free all CUDA memory. `ModelHost` owns the image side of the GPU mutex while the model is loaded, yields to a video,
 * unloads after an idle time, enforces the job timeout and logs VRAM use at load, after each job and at unload.
 */

/** A whole job (verify, start, load, every candidate) must finish within this; the server's cap is 6 min. */
export const IMAGE_JOB_TIMEOUT_MS = 180_000;
/** Default idle time before the model is unloaded (AOM_IMAGE_IDLE_UNLOAD_SECONDS). */
export const IMAGE_IDLE_UNLOAD_MS = 300_000;
/** How often the host asks whether a video wants the GPU (other processes on the host). */
export const VIDEO_WANTED_POLL_MS = 2_000;
/** The size the model renders; every cover size is resized and centre-cropped from it. */
export const IMAGE_RENDER_SIZE = { width: 1344, height: 768 } as const;
/** Used when the job brings no negative prompt, so "no text" never depends on the server alone. */
export const IMAGE_NEGATIVE_PROMPT =
  'text, letters, words, typography, caption, watermark, signature, logo, numbers';

export interface Vram {
  usedMiB: number;
  totalMiB: number;
}
export interface GpuProbe {
  vram(): Promise<Vram | null>;
}

/** nvidia-smi --query-gpu=memory.used,memory.total (5 s timeout); null when it is absent or fails. */
export function nvidiaSmiProbe(spawn: typeof nodeSpawn = nodeSpawn): GpuProbe {
  return {
    vram: () =>
      new Promise((resolve) => {
        let out = '';
        let child: ChildProcess;
        try {
          child = spawn(
            'nvidia-smi',
            ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'],
            { stdio: ['ignore', 'pipe', 'ignore'] },
          );
        } catch {
          return resolve(null);
        }
        const t = setTimeout(() => child.kill('SIGKILL'), 5_000);
        child.stdout?.on('data', (c: Buffer) => {
          out += c.toString();
        });
        child.on('error', () => resolve(null));
        child.on('close', (code) => {
          clearTimeout(t);
          const m = /^\s*(\d+)\s*,\s*(\d+)/.exec(out);
          resolve(code === 0 && m ? { usedMiB: Number(m[1]), totalMiB: Number(m[2]) } : null);
        });
      }),
  };
}

export interface TorchVram {
  allocatedMiB?: number;
  reservedMiB?: number;
  freeMiB?: number;
  totalMiB?: number;
  peakMiB?: number;
}
export interface LoadInfo {
  seconds: number;
  vram?: TorchVram;
}
export interface GenerateRequest {
  prompt: string;
  style: string;
  negative: string;
  seeds: number[];
  width: number;
  height: number;
  steps: number;
  guidance: number;
  outDir: string;
  sizes: string[];
}
export interface CandidateFiles {
  index: number;
  /** size -> file name inside outDir */
  files: Record<string, string>;
  seconds?: number;
}
export interface DoneInfo {
  truncated?: boolean;
  vram?: TorchVram;
}

/** The model process. The real one spawns the jail and image-gen.py; tests pass a fake. */
export interface RuntimeProcess {
  hello(): Promise<{ net: string }>;
  load(): Promise<LoadInfo>;
  generate(req: GenerateRequest, onCandidate: (c: CandidateFiles) => void): Promise<DoneInfo>;
  /** stdin EOF, SIGTERM after 5 s, SIGKILL after 10 s; resolves when the process is gone. Never rejects. */
  stop(): Promise<void>;
}

/** What a job asks for (from the claim's `input`). */
export interface JobRequest {
  prompt: string;
  stylePrompt: string;
  negativePrompt: string;
  count: number;
  sizes: string[];
  outDir: string;
  /** Shown in log lines (the job id); never the prompt. */
  label?: string;
}

export class ImageJobTimeout extends Error {
  constructor(readonly ms: number) {
    super(`no result after ${Math.round(ms / 1000)} s`);
    this.name = 'ImageJobTimeout';
  }
}
/** The runtime said nothing about, or something other than, a blocked network: it is never used. */
export class IsolationRefused extends Error {
  constructor(reason: string) {
    super(`no network isolation: ${reason}`);
    this.name = 'IsolationRefused';
  }
}
/** The runtime failed (an error answer, or it exited). The message is short and holds no paths outside the job. */
export class RuntimeFailed extends Error {
  constructor(message: string) {
    super(message.slice(0, 300));
    this.name = 'RuntimeFailed';
  }
}

const fmtVram = (v: Vram | null) => (v ? `${v.usedMiB}/${v.totalMiB} MiB used` : 'unknown');

type HostState = 'free' | 'reserved' | 'loaded' | 'busy';

export interface ModelHostOptions {
  mutex: GpuMutex;
  /** Starts the model process for the verified model directory. */
  spawnRuntime: (modelDir: string) => RuntimeProcess;
  /** Verifies the weights (before every load) and returns the model directory; throws WeightsRefused. */
  verify: () => Promise<string>;
  probe: GpuProbe;
  idleUnloadMs?: number;
  jobTimeoutMs?: number;
  videoPollMs?: number;
  log: (l: string) => void;
  now?: () => number;
  steps?: number;
  guidance?: number;
}

export class ModelHost {
  private hold: GpuHold | null = null;
  private proc: RuntimeProcess | null = null;
  private busy = false;
  private yieldAfterJob = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private unloading: Promise<void> | null = null;
  /** The live job; cleared by unload, so work that outlived its job (timeout, abort) never starts the model. */
  private job: object | null = null;
  private readonly now: () => number;
  private readonly idleUnloadMs: number;
  private readonly jobTimeoutMs: number;

  constructor(private readonly o: ModelHostOptions) {
    this.now = o.now ?? Date.now;
    this.idleUnloadMs = o.idleUnloadMs ?? IMAGE_IDLE_UNLOAD_MS;
    this.jobTimeoutMs = o.jobTimeoutMs ?? IMAGE_JOB_TIMEOUT_MS;
  }

  get state(): HostState {
    if (!this.hold) return 'free';
    if (this.busy) return 'busy';
    return this.proc ? 'loaded' : 'reserved';
  }

  /** True when the image side may take a job now: it holds the GPU, or got it without waiting. */
  async tryReserve(): Promise<boolean> {
    if (this.unloading) await this.unloading;
    if (this.hold) {
      if (this.yieldAfterJob || (await this.o.mutex.videoWanted())) {
        await this.unload('video');
        return false;
      }
      return true;
    }
    const hold = await this.o.mutex.tryAcquireImage();
    if (!hold) return false;
    this.hold = hold;
    this.yieldAfterJob = false;
    this.watchVideo();
    return true;
  }

  private watchVideo(): void {
    this.unsubscribe = this.o.mutex.onVideoWanted(() => this.onVideoWanted());
    this.pollTimer = setInterval(() => {
      void this.o.mutex
        .videoWanted()
        .then((w) => w && this.onVideoWanted())
        .catch(() => {});
    }, this.o.videoPollMs ?? VIDEO_WANTED_POLL_MS);
  }

  private onVideoWanted(): void {
    if (!this.hold) return;
    if (this.busy) this.yieldAfterJob = true;
    else void this.unload('video');
  }

  /**
   * Runs one job: verify the weights, start and load the model if needed, generate. On a timeout or an abort the
   * process is ended (VRAM freed) and the GPU released before this rejects.
   */
  async generate(req: JobRequest, signal: AbortSignal): Promise<CandidateFiles[]> {
    if (!this.hold) throw new Error('the image side does not hold the GPU');
    if (this.busy) throw new Error('the model host is busy');
    this.busy = true;
    this.clearIdle();
    const job = {};
    this.job = job;
    const started = this.now();
    const candidates: CandidateFiles[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ImageJobTimeout(this.jobTimeoutMs)), this.jobTimeoutMs);
      onAbort = () => reject(Object.assign(new Error('the job was aborted'), { name: 'AbortError' }));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    let failed = false;
    try {
      const work = this.run(req, candidates, job);
      // after a timeout the work rejects too (its process was ended); that rejection is already handled here
      work.catch(() => {});
      stopped.catch(() => {});
      const done = await Promise.race([work, stopped]);
      const seconds = ((this.now() - started) / 1000).toFixed(1);
      const vram = await this.o.probe.vram();
      const peak = done.vram?.peakMiB !== undefined ? `, peak ${Math.round(done.vram.peakMiB)} MiB` : '';
      const label = req.label ? `image job ${req.label}` : 'image job';
      this.o.log(`${label}: ${candidates.length} candidates in ${seconds}s; VRAM ${fmtVram(vram)}${peak}`);
      if (done.truncated) this.o.log('image job: the brief was shortened to fit the model (77 tokens)');
      return candidates;
    } catch (e) {
      failed = true;
      await this.unload(e instanceof ImageJobTimeout ? 'timeout' : 'error');
      throw e;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (this.job === job) this.job = null;
      this.busy = false;
      if (!failed) {
        if (this.yieldAfterJob) await this.unload('video');
        else this.armIdle();
      }
    }
  }

  private async run(req: JobRequest, out: CandidateFiles[], job: object): Promise<DoneInfo> {
    if (!this.proc) {
      const dir = await this.o.verify();
      // the job may have timed out or been aborted while the weights were hashed: the GPU is then already
      // released, and starting the model now would load it next to a video render
      if (this.job !== job || !this.hold) throw new Error('the job ended before the model was started');
      const t0 = this.now();
      const proc = this.o.spawnRuntime(dir);
      this.proc = proc;
      const hello = await proc.hello();
      if (hello.net !== 'blocked')
        throw new IsolationRefused(`the runtime reported net=${String(hello.net)}`);
      const loaded = await proc.load();
      const vram = await this.o.probe.vram();
      const torch =
        loaded.vram?.allocatedMiB !== undefined ? ` (torch ${Math.round(loaded.vram.allocatedMiB)} MiB)` : '';
      this.o.log(
        `image model: loaded ${IMAGE_MODEL.id} in ${((this.now() - t0) / 1000).toFixed(1)}s; VRAM ${fmtVram(vram)}${torch}`,
      );
    }
    const seeds = Array.from({ length: req.count }, () => randomInt(0, 2 ** 31 - 1));
    return this.proc.generate(
      {
        prompt: req.prompt,
        style: req.stylePrompt,
        negative: req.negativePrompt.trim() || IMAGE_NEGATIVE_PROMPT,
        seeds,
        width: IMAGE_RENDER_SIZE.width,
        height: IMAGE_RENDER_SIZE.height,
        steps: this.o.steps ?? 25,
        guidance: this.o.guidance ?? 6.0,
        outDir: req.outDir,
        sizes: req.sizes,
      },
      (c) => out.push(c),
    );
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private armIdle(): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => void this.unload('idle'), this.idleUnloadMs);
  }

  /** Ends the model process (logs VRAM), then releases the GPU. Idempotent. */
  unload(reason: 'idle' | 'video' | 'timeout' | 'error' | 'shutdown'): Promise<void> {
    if (this.unloading) return this.unloading;
    this.unloading = (async () => {
      this.clearIdle();
      if (this.pollTimer) clearInterval(this.pollTimer);
      this.pollTimer = null;
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.job = null;
      const proc = this.proc;
      this.proc = null;
      if (proc) {
        await proc.stop();
        const vram = await this.o.probe.vram();
        const why = reason === 'idle' ? `idle ${Math.round(this.idleUnloadMs / 1000)}s` : reason;
        this.o.log(`image model: unloaded (${why}); VRAM ${fmtVram(vram)}`);
      }
      const hold = this.hold;
      this.hold = null;
      this.yieldAfterJob = false;
      await hold?.release();
    })().finally(() => {
      this.unloading = null;
    });
    return this.unloading;
  }

  /** Releases a reservation that ended with no job (nothing to claim), when the model is not loaded. */
  async releaseIfIdle(): Promise<void> {
    if (this.hold && !this.proc && !this.busy) await this.unload('idle');
  }
}

// ---- The real runtime process: the jail + image-gen.py, JSON lines.

interface Waiter {
  match: (e: RuntimeEvent) => boolean;
  resolve: (e: RuntimeEvent) => void;
  reject: (e: Error) => void;
}
interface RuntimeEvent {
  event?: string;
  [k: string]: unknown;
}

/** Spawns `python net-jail.py -- python image-gen.py --serve --model-dir <dir>` with the allow-listed environment. */
export function spawnImageRuntime(o: {
  python: string;
  modelDir: string;
  /** Scratch home of the runtime (HF_HOME lives under it). */
  home: string;
  env?: Readonly<Record<string, string | undefined>>;
  spawn?: typeof nodeSpawn;
  log?: (l: string) => void;
}): RuntimeProcess {
  const [bin, args] = isolatedArgv(o.python, o.python, [
    '-I',
    assetPath('image-gen.py'),
    '--serve',
    '--model-dir',
    o.modelDir,
  ]);
  const child = (o.spawn ?? nodeSpawn)(bin, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: isolatedEnv(isolatedEnvBase(o.env ?? process.env, o.home)),
  });
  let buf = '';
  let err = '';
  let dead: Error | undefined;
  const waiters: Waiter[] = [];
  const events: RuntimeEvent[] = [];
  const closed = new Promise<void>((resolve) => {
    child.on('close', (code) => {
      die(
        code === JAIL_EXIT
          ? new IsolationRefused(jailReason(err))
          : new RuntimeFailed(`the model process exited ${code}`),
      );
      resolve();
    });
  });
  const die = (e: Error) => {
    dead ??= e;
    for (const w of waiters.splice(0)) w.reject(dead);
  };
  child.on('error', (e) => die(new RuntimeFailed(`cannot start the model process: ${e.message}`)));
  child.stdin?.on('error', () => {});
  child.stderr?.on('data', (c: Buffer) => {
    err = (err + c.toString()).slice(-8000);
  });
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (s: string) => {
    buf += s;
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      if (!line) continue;
      let e: RuntimeEvent;
      try {
        e = JSON.parse(line) as RuntimeEvent;
      } catch {
        continue;
      }
      dispatch(e);
    }
  });
  let onEvent: ((e: RuntimeEvent) => void) | null = null;
  const dispatch = (e: RuntimeEvent) => {
    onEvent?.(e);
    const i = waiters.findIndex((w) => w.match(e));
    if (i >= 0) {
      const [w] = waiters.splice(i, 1);
      if (e.event === 'error') w?.reject(new RuntimeFailed(String(e.message ?? 'error')));
      else w?.resolve(e);
    } else events.push(e);
  };
  const next = (names: string[]): Promise<RuntimeEvent> => {
    const match = (e: RuntimeEvent) => names.includes(String(e.event)) || e.event === 'error';
    const i = events.findIndex(match);
    if (i >= 0) {
      const [e] = events.splice(i, 1);
      if (e?.event === 'error') return Promise.reject(new RuntimeFailed(String(e.message ?? 'error')));
      return Promise.resolve(e as RuntimeEvent);
    }
    if (dead) return Promise.reject(dead);
    return new Promise((resolve, reject) => waiters.push({ match, resolve, reject }));
  };
  const send = (msg: unknown) => child.stdin?.write(`${JSON.stringify(msg)}\n`);
  return {
    async hello() {
      const e = await next(['hello']);
      return { net: String(e.net) };
    },
    async load() {
      send({ op: 'load' });
      const e = await next(['loaded']);
      return { seconds: Number(e.seconds ?? 0), vram: e.vram as TorchVram | undefined };
    },
    async generate(req, onCandidate) {
      onEvent = (e) => {
        if (e.event === 'candidate')
          onCandidate({
            index: Number(e.index),
            files: (e.files ?? {}) as Record<string, string>,
            seconds: Number(e.seconds ?? 0),
          });
      };
      try {
        send({ op: 'generate', ...req });
        const e = await next(['done']);
        return { truncated: e.truncated === true, vram: e.vram as TorchVram | undefined };
      } finally {
        onEvent = null;
        events.splice(0, events.length, ...events.filter((x) => x.event !== 'candidate'));
      }
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.stdin?.end();
      const term = setTimeout(() => child.kill('SIGTERM'), 5_000);
      const kill = setTimeout(() => child.kill('SIGKILL'), 10_000);
      try {
        await closed;
      } finally {
        clearTimeout(term);
        clearTimeout(kill);
      }
    },
  };
}
