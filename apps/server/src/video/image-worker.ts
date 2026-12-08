import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  BLOG_COVER_ASSET,
  BLOG_COVER_SIZES,
  IMAGE_CANDIDATE_FILE_RE,
  type ImageClaimResponse,
  ImageClaimResponseSchema,
  type ImageFailRequest,
} from '@aom/shared';
import {
  type CandidateFiles,
  checkIsolation as defaultCheckIsolation,
  ensureWeights as defaultEnsureWeights,
  IMAGE_IDLE_UNLOAD_MS,
  ImageJobTimeout,
  IsolationRefused,
  imageModelVersion,
  type ModelHost,
  reportedFileName,
  WeightsNotPinned,
  WeightsRefused,
} from '@aom/video';
import { type PushDeps, pushArtifacts, sha256File } from './push-client.ts';
import { HttpFailure, MAX_BACKOFF_MS, type WorkerApi } from './worker-api.ts';

/**
 * The image job loop of the remote render worker: a second loop next to the video loop (whose claiming is unchanged).
 * It claims an image job only when it can start it at once (it holds the GPU, or got it without waiting), runs the local
 * model, checks every PNG, uploads the candidates with their SHA-256 and completes. On any failure it reports `fail`
 * and never completes, so the post keeps its stock cover; the retry, the failure streak and the Desk items are the
 * server's. Image jobs run only on the remote worker: the in-process worker is CPU-only.
 */

/** Idle poll of the image loop (the server defines none for images). */
export const IMAGE_IDLE_POLL_MS = 15_000;
/** After refused weights (reported) or no network isolation, image work pauses this long, then checks again. */
export const IMAGE_REFUSED_PAUSE_MS = 6 * 3_600_000;
/** After an unexpected error in the image loop (for example the GPU lock failing), image work waits this long. */
export const IMAGE_ERROR_PAUSE_MS = 60_000;

export interface ImageWorkerConfig {
  /** The weight cache on the host (absolute). Setting AOM_IMAGE_WEIGHTS_DIR switches image jobs on. */
  weightsDir: string;
  /** The Python of the image runtime. */
  python: string;
  idleUnloadMs: number;
  /** The host GPU lock shared by every GPU process on the host. */
  gpuLockFile: string;
}

/** Image settings of the remote worker; null when AOM_IMAGE_WEIGHTS_DIR is unset (image jobs off). Throws when wrong. */
export function imageWorkerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ImageWorkerConfig | null {
  const dir = env.AOM_IMAGE_WEIGHTS_DIR?.trim();
  if (!dir) return null;
  if (!isAbsolute(dir)) throw new Error('AOM_IMAGE_WEIGHTS_DIR must be an absolute path.');
  let idleUnloadMs = IMAGE_IDLE_UNLOAD_MS;
  const idle = env.AOM_IMAGE_IDLE_UNLOAD_SECONDS?.trim();
  if (idle) {
    const n = Number(idle);
    if (!/^\d+$/.test(idle) || n < 30 || n > 86_400)
      throw new Error('AOM_IMAGE_IDLE_UNLOAD_SECONDS must be a whole number of seconds from 30 to 86400.');
    idleUnloadMs = n * 1000;
  }
  const lock = env.AOM_GPU_LOCK_FILE?.trim() || join(dir, 'gpu.lock');
  if (!isAbsolute(lock)) throw new Error('AOM_GPU_LOCK_FILE must be an absolute path.');
  const home = env.AOM_VIDEO_HOME || join(process.env.HOME || '/root', '.aom-video');
  return {
    weightsDir: dir,
    python: env.AOM_IMAGE_PYTHON?.trim() || join(home, 'image-venv/bin/python'),
    idleUnloadMs,
    gpuLockFile: lock,
  };
}

export type ImageTickOutcome =
  | 'idle'
  | 'busy-gpu'
  | 'done'
  | 'failed'
  | 'lost'
  | 'paused'
  | 'reported'
  | 'backoff'
  | 'outdated'
  | 'refused';

export interface ImageWorkerDeps {
  ensureWeights?: (dir: string) => Promise<void>;
  checkIsolation?: (python: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
  push?: PushDeps;
  sleep?: (ms: number) => Promise<void>;
  log?: (l: string) => void;
  now?: () => number;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class InvalidOutput extends Error {}

/** Checks one PNG: signature, IHDR, exact size, at most the cover asset limit. Throws InvalidOutput. */
export async function checkPng(path: string, name: string, size: string): Promise<void> {
  const st = await stat(path).catch(() => null);
  if (!st) throw new InvalidOutput(`${name}: missing`);
  if (st.size > BLOG_COVER_ASSET.maxBytes) throw new InvalidOutput(`${name}: larger than 5 MB`);
  const head = (await readFile(path)).subarray(0, 24);
  if (head.length < 24 || !head.subarray(0, 8).equals(PNG_SIG) || head.toString('latin1', 12, 16) !== 'IHDR')
    throw new InvalidOutput(`${name}: not a PNG`);
  const [w, h] = size.split('x').map(Number);
  if (head.readUInt32BE(16) !== w || head.readUInt32BE(20) !== h)
    throw new InvalidOutput(`${name}: not ${size}`);
}

export class ImageWorker {
  private pendingRefusal: { file: string } | null = null;
  private pausedUntil = 0;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (l: string) => void;
  private readonly now: () => number;

  constructor(
    private readonly api: WorkerApi,
    private readonly host: ModelHost,
    private readonly cfg: { weightsDir: string; python: string; outRoot: string },
    private readonly deps: ImageWorkerDeps = {},
  ) {
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.log = deps.log ?? ((l) => console.log(l));
    this.now = deps.now ?? Date.now;
  }

  get refusalPending(): boolean {
    return this.pendingRefusal !== null;
  }

  /** Checks the network isolation, then downloads and checks the weights (never inside a job). */
  async start(): Promise<'ready' | 'off' | 'refused'> {
    const iso = await (this.deps.checkIsolation ?? defaultCheckIsolation)(this.cfg.python);
    if (!iso.ok) {
      this.log(`image jobs off: no network isolation (${iso.reason})`);
      this.pausedUntil = this.now() + IMAGE_REFUSED_PAUSE_MS;
      return 'off';
    }
    try {
      await (this.deps.ensureWeights ?? ((d) => defaultEnsureWeights(d, { log: this.log })))(
        this.cfg.weightsDir,
      );
    } catch (e) {
      if (e instanceof WeightsRefused) {
        this.refuse(e);
        return 'refused';
      }
      const why =
        e instanceof WeightsNotPinned ? e.message : `weights download failed: ${(e as Error).message}`;
      this.log(`image jobs off: ${why.slice(0, 300)}`);
      this.pausedUntil = this.now() + IMAGE_REFUSED_PAUSE_MS;
      return 'off';
    }
    this.pausedUntil = 0;
    this.log(`image jobs on: ${imageModelVersion()}`);
    return 'ready';
  }

  private refuse(e: WeightsRefused): void {
    this.pendingRefusal = { file: e.file };
    this.pausedUntil = this.now() + IMAGE_REFUSED_PAUSE_MS;
  }

  private weightsBody(file: string) {
    return { file: reportedFileName(file), version: imageModelVersion() };
  }

  private async claim(): Promise<
    { job: ImageClaimResponse } | { outcome: ImageTickOutcome; waitMs: number }
  > {
    try {
      const r = await this.api.call('POST', '/api/render/image-jobs/claim', { version: this.api.version });
      this.api.resetBackoff();
      if (r.status === 204 || !r.json) return { outcome: 'idle', waitMs: IMAGE_IDLE_POLL_MS };
      return { job: ImageClaimResponseSchema.parse(r.json) };
    } catch (err) {
      if (err instanceof HttpFailure && err.code === 'worker_outdated') {
        this.log(`image worker: ${err.message}`);
        return { outcome: 'outdated', waitMs: IMAGE_IDLE_POLL_MS * 4 };
      }
      if (err instanceof HttpFailure && err.status === 401) {
        this.log('image worker: the server refused the worker token');
        return { outcome: 'refused', waitMs: MAX_BACKOFF_MS };
      }
      this.log(`image worker: claim failed: ${(err as Error).message}`);
      return { outcome: 'backoff', waitMs: this.api.nextBackoff() };
    }
  }

  private async fail(job: ImageClaimResponse, body: Omit<ImageFailRequest, 'attempt'>): Promise<void> {
    await this.api
      .call('POST', `/api/render/image-jobs/${job.jobId}/fail`, {
        attempt: job.attempt,
        ...body,
        message: body.message.slice(0, 480),
      })
      .catch((e) => this.log(`image worker: reporting the failure failed: ${(e as Error).message}`));
  }

  async tick(): Promise<{ outcome: ImageTickOutcome; waitMs: number }> {
    // 1. a refusal found outside a job is reported through one claimed job (there is no worker-level route)
    if (this.pendingRefusal) {
      const c = await this.claim();
      if (!('job' in c)) return { ...c, outcome: c.outcome === 'idle' ? 'paused' : c.outcome };
      const file = this.pendingRefusal.file;
      await this.fail(c.job, {
        reason: 'weights_refused',
        message: `weights refused: ${reportedFileName(file)}`,
        weights: this.weightsBody(file),
      });
      this.pendingRefusal = null;
      this.log(`image worker: reported refused weights (${reportedFileName(file)}) with job ${c.job.jobId}`);
      return { outcome: 'reported', waitMs: IMAGE_IDLE_POLL_MS };
    }
    // 2. paused (refused weights, no isolation): check again after the pause
    if (this.pausedUntil) {
      if (this.now() < this.pausedUntil) return { outcome: 'paused', waitMs: IMAGE_IDLE_POLL_MS * 4 };
      const s = await this.start();
      if (s !== 'ready') return { outcome: 'paused', waitMs: IMAGE_IDLE_POLL_MS };
    }
    // 3. never claim a job that cannot start at once: no image lease ever waits behind a video
    if (!(await this.host.tryReserve())) return { outcome: 'busy-gpu', waitMs: IMAGE_IDLE_POLL_MS };
    const c = await this.claim();
    if (!('job' in c)) {
      await this.host.releaseIfIdle();
      return c;
    }
    return { outcome: await this.runJob(c.job), waitMs: 0 };
  }

  private async runJob(job: ImageClaimResponse): Promise<ImageTickOutcome> {
    const outDir = join(this.cfg.outRoot, `image-${job.jobId}`);
    const abort = new AbortController();
    let lost = false;
    let inFlight = false;
    const beat = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      this.api
        .call('POST', `/api/render/image-jobs/${job.jobId}/heartbeat`, { attempt: job.attempt })
        .catch((err) => {
          if (err instanceof HttpFailure && err.status === 409) {
            lost = true;
            abort.abort();
          }
          this.log(`image worker: heartbeat: ${(err as Error).message}`);
        })
        .finally(() => {
          inFlight = false;
        });
    }, job.heartbeatMs);
    const started = this.now();
    try {
      this.log(`image worker: claimed image job ${job.jobId} (attempt ${job.attempt})`);
      const sizes = job.input.sizes;
      if (sizes.length !== BLOG_COVER_SIZES.length || sizes.some((s, i) => s !== BLOG_COVER_SIZES[i]))
        throw new InvalidOutput(
          `the job asks for sizes ${sizes.join(',')}, this worker makes ${BLOG_COVER_SIZES.join(',')}`,
        );
      await rm(outDir, { recursive: true, force: true });
      await mkdir(outDir, { recursive: true });
      const candidates = await this.host.generate(
        {
          prompt: job.input.prompt,
          stylePrompt: job.input.stylePrompt,
          negativePrompt: job.input.negativePrompt,
          count: job.input.candidates,
          sizes,
          outDir,
          label: job.jobId,
        },
        abort.signal,
      );
      if (lost) {
        this.log(`image worker: image job ${job.jobId} lost its lease; nothing is uploaded`);
        return 'lost';
      }
      const files = await this.validate(job, candidates, outDir);
      await pushArtifacts(
        {
          token: this.api.token,
          version: this.api.version,
          urlOf: (name) => this.api.resolve(job.uploadUrls[name] as string),
        },
        files.map((f) => join(outDir, f)),
        this.deps.push,
      );
      const body: Record<string, { sha256: string; size: number }> = {};
      for (const f of files) {
        const p = join(outDir, f);
        body[f] = { sha256: await sha256File(p), size: (await stat(p)).size };
      }
      await this.api.call('POST', `/api/render/image-jobs/${job.jobId}/complete`, {
        attempt: job.attempt,
        files: body,
      });
      this.log(
        `image worker: image job ${job.jobId} done (${imageModelVersion()}, ${files.length / BLOG_COVER_SIZES.length} candidates, ${((this.now() - started) / 1000).toFixed(1)}s)`,
      );
      return 'done';
    } catch (err) {
      // a 409 from complete or from an upload: the lease went to another attempt, nothing to report
      const conflict =
        (err instanceof HttpFailure && err.status === 409) ||
        (err instanceof Error && /^push of \S+ refused: HTTP 409\b/.test(err.message));
      if (lost || conflict) {
        this.log(`image worker: image job ${job.jobId} lost its lease`);
        return 'lost';
      }
      if (err instanceof WeightsRefused) {
        this.pausedUntil = this.now() + IMAGE_REFUSED_PAUSE_MS;
        await this.fail(job, {
          reason: 'weights_refused',
          message: `weights refused: ${reportedFileName(err.file)}`,
          weights: this.weightsBody(err.file),
        });
        this.log(`image worker: image job ${job.jobId} failed: weights refused; image jobs paused`);
        return 'failed';
      }
      const message = this.failMessage(err);
      if (err instanceof IsolationRefused) this.pausedUntil = this.now() + IMAGE_REFUSED_PAUSE_MS;
      this.log(`image worker: image job ${job.jobId} failed: ${message}`);
      await this.fail(job, { reason: 'error', message });
      return 'failed';
    } finally {
      clearInterval(beat);
      await rm(outDir, { recursive: true, force: true }).catch(() => {});
      // a job that ended before the model was started (a bad request) must not keep the GPU reserved
      await this.host.releaseIfIdle().catch(() => {});
    }
  }

  private failMessage(err: unknown): string {
    if (err instanceof ImageJobTimeout) return `timeout: no result after ${Math.round(err.ms / 1000)} s`;
    if (err instanceof InvalidOutput) return `invalid_output: ${err.message}`;
    const m = err instanceof Error ? err.message : String(err);
    // a 400 from complete (for example two identical candidates) is the output's fault
    if (err instanceof HttpFailure && err.status === 400) return `invalid_output: ${m}`;
    return `runtime: ${m}`;
  }

  /** Every PNG checked before anything is uploaded; candidates c1..cN with no gaps, 3 <= N <= the job's count. */
  private async validate(
    job: ImageClaimResponse,
    candidates: CandidateFiles[],
    outDir: string,
  ): Promise<string[]> {
    const sizes = job.input.sizes;
    const n = candidates.length;
    if (n < 3 || n > job.input.candidates)
      throw new InvalidOutput(`${n} candidates (expected 3 to ${job.input.candidates})`);
    const files: string[] = [];
    for (const [i, c] of [...candidates].sort((a, b) => a.index - b.index).entries()) {
      if (c.index !== i + 1) throw new InvalidOutput(`candidate c${i + 1} is missing`);
      for (const size of sizes) {
        const name = c.files[size];
        if (
          name !== `c${c.index}-${size}.png` ||
          !IMAGE_CANDIDATE_FILE_RE.test(name) ||
          !job.uploadUrls[name]
        )
          throw new InvalidOutput(`candidate c${c.index} has no ${size} file`);
        await checkPng(join(outDir, name), name, size);
        files.push(name);
      }
    }
    return files;
  }

  /**
   * Start (isolation check, weight download: can take long) and then loop. The video loop runs beside this from the
   * first moment, so a long download never holds up a video render.
   */
  async run(stopping: () => boolean): Promise<void> {
    try {
      await this.start();
    } catch (e) {
      this.log(`image jobs off: ${(e as Error).message.slice(0, 300)}`);
      this.pausedUntil = this.now() + IMAGE_REFUSED_PAUSE_MS;
    }
    await this.loop(stopping);
  }

  async loop(stopping: () => boolean): Promise<void> {
    while (!stopping()) {
      let waitMs: number;
      try {
        ({ waitMs } = await this.tick());
      } catch (e) {
        // an unexpected error (for example the GPU lock failing) must never end the worker: the video loop
        // runs beside this one and a render may be in flight
        this.log(`image jobs off for now: ${(e as Error).message.slice(0, 300)}`);
        await this.host.releaseIfIdle().catch(() => {});
        waitMs = IMAGE_ERROR_PAUSE_MS;
      }
      if (waitMs > 0 && !stopping()) await this.sleep(waitMs);
    }
    await this.host.unload('shutdown');
  }
}
