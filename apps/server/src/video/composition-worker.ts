import { createHash } from 'node:crypto';
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BLOG_COVER_ASSET,
  BLOG_COVER_SIZES,
  type CompositionClaimResponse,
  CompositionClaimResponseSchema,
  compositionFileName,
} from '@aom/shared';
import { type ComposeFn, defaultCompose, InvalidOutput, renderComposedFiles } from './composition-render.ts';
import { type PushDeps, pushArtifacts, sha256File } from './push-client.ts';
import { HttpFailure, MAX_BACKOFF_MS, type WorkerApi } from './worker-api.ts';

/**
 * The composition loop of the remote render worker (branded blog covers): a loop next to the video and image loops. It
 * claims a composition job, fetches the background through its signed link, renders the three sizes with one browser
 * launch (renderComposition of @aom/video), checks every PNG, uploads them with their SHA-256 and completes. On a
 * failure it reports `fail` with the reason; the backoff is the server's. It loads no model and never takes the host
 * GPU lock. No database, no command imports.
 */

/** Idle poll of the composition loop. */
export const COMPOSITION_IDLE_POLL_MS = 15_000;
/** After an unexpected error in the loop, composition waits this long. */
export const COMPOSITION_ERROR_PAUSE_MS = 60_000;

export type CompositionTickOutcome =
  | 'idle'
  | 'done'
  | 'stale'
  | 'failed'
  | 'lost'
  | 'backoff'
  | 'outdated'
  | 'refused';

export interface CompositionWorkerDeps {
  compose?: ComposeFn;
  push?: PushDeps;
  /** The fetch of the background download (default: global fetch). */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (l: string) => void;
  now?: () => number;
}

/** Reads a response body, refusing more than `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max)
    throw new Error(`the background is larger than ${max} bytes`);
  if (!res.body) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`the background is larger than ${max} bytes`);
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

export class CompositionWorker {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (l: string) => void;
  private readonly now: () => number;

  constructor(
    private readonly api: WorkerApi,
    private readonly cfg: { outRoot: string },
    private readonly deps: CompositionWorkerDeps = {},
  ) {
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.log = deps.log ?? ((l) => console.log(l));
    this.now = deps.now ?? Date.now;
  }

  private async claim(): Promise<
    { job: CompositionClaimResponse } | { outcome: CompositionTickOutcome; waitMs: number }
  > {
    try {
      const r = await this.api.call('POST', '/api/render/composition-jobs/claim', {
        version: this.api.version,
      });
      this.api.resetBackoff();
      if (r.status === 204 || !r.json) return { outcome: 'idle', waitMs: COMPOSITION_IDLE_POLL_MS };
      return { job: CompositionClaimResponseSchema.parse(r.json) };
    } catch (err) {
      if (err instanceof HttpFailure && err.code === 'worker_outdated') {
        this.log(`composition worker: ${err.message}`);
        return { outcome: 'outdated', waitMs: COMPOSITION_IDLE_POLL_MS * 4 };
      }
      if (err instanceof HttpFailure && err.status === 401) {
        this.log('composition worker: the server refused the worker token');
        return { outcome: 'refused', waitMs: MAX_BACKOFF_MS };
      }
      this.log(`composition worker: claim failed: ${(err as Error).message}`);
      return { outcome: 'backoff', waitMs: this.api.nextBackoff() };
    }
  }

  private async fail(job: CompositionClaimResponse, message: string): Promise<void> {
    await this.api
      .call('POST', `/api/render/composition-jobs/${job.jobId}/fail`, {
        attempt: job.attempt,
        message: message.replace(/\s+/g, ' ').trim().slice(0, 480),
      })
      .catch((e) => this.log(`composition worker: reporting the failure failed: ${(e as Error).message}`));
  }

  async tick(): Promise<{ outcome: CompositionTickOutcome; waitMs: number }> {
    const c = await this.claim();
    if (!('job' in c)) return c;
    return { outcome: await this.runJob(c.job), waitMs: 0 };
  }

  /** Downloads the background through its signed link (bearer and version header too) and checks size and sha256. */
  private async fetchBackground(job: CompositionClaimResponse, file: string): Promise<void> {
    const bg = job.input.background;
    const res = await (this.deps.fetch ?? fetch)(this.api.resolve(bg.url), {
      method: 'GET',
      headers: this.api.headers(false),
      redirect: 'error',
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new HttpFailure(
        res.status,
        null,
        `background download -> HTTP ${res.status} ${text.slice(0, 200)}`,
      );
    }
    const data = await readCapped(res, Math.min(bg.bytes, BLOG_COVER_ASSET.maxBytes));
    if (data.length !== bg.bytes) throw new Error(`the background is ${data.length} bytes, not ${bg.bytes}`);
    if (createHash('sha256').update(data).digest('hex') !== bg.sha256)
      throw new Error('the background does not match its sha256');
    await writeFile(file, data);
  }

  private async runJob(job: CompositionClaimResponse): Promise<CompositionTickOutcome> {
    const outDir = join(this.cfg.outRoot, `compose-${job.jobId}`);
    let lost = false;
    let inFlight = false;
    const beat = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      this.api
        .call('POST', `/api/render/composition-jobs/${job.jobId}/heartbeat`, { attempt: job.attempt })
        .catch((err) => {
          if (err instanceof HttpFailure && err.status === 409) lost = true;
          this.log(`composition worker: heartbeat: ${(err as Error).message}`);
        })
        .finally(() => {
          inFlight = false;
        });
    }, job.heartbeatMs);
    const started = this.now();
    try {
      this.log(`composition worker: claimed composition job ${job.jobId} (attempt ${job.attempt})`);
      const sizes = job.input.sizes;
      if (sizes.length !== BLOG_COVER_SIZES.length || sizes.some((s, i) => s !== BLOG_COVER_SIZES[i]))
        throw new InvalidOutput(
          `the job asks for sizes ${sizes.join(',')}, this worker makes ${BLOG_COVER_SIZES.join(',')}`,
        );
      await rm(outDir, { recursive: true, force: true });
      await mkdir(outDir, { recursive: true });
      const bgFile = join(outDir, 'background.png');
      await this.fetchBackground(job, bgFile);
      const renderDir = join(outDir, 'render');
      await mkdir(renderDir, { recursive: true });
      // one renderComposition call: one browser launch for all three sizes
      const out = await renderComposedFiles(
        this.deps.compose ?? defaultCompose,
        { headline: job.input.headline, kicker: job.input.kicker, background: bgFile },
        renderDir,
      );
      if (out.blockedRequests) this.log(`composition worker: ${out.blockedRequests} requests refused`);
      if (lost) {
        this.log(`composition worker: composition job ${job.jobId} lost its lease; nothing is uploaded`);
        return 'lost';
      }
      // upload under the file names the server expects (composed-<size>.png)
      const upload = join(outDir, 'upload');
      await mkdir(upload, { recursive: true });
      const files: string[] = [];
      for (const size of BLOG_COVER_SIZES) {
        const name = compositionFileName(size);
        if (!job.uploadUrls[name]) throw new InvalidOutput(`the job has no upload link for ${name}`);
        await copyFile(out.files[size], join(upload, name));
        files.push(name);
      }
      await pushArtifacts(
        {
          token: this.api.token,
          version: this.api.version,
          urlOf: (name) => this.api.resolve(job.uploadUrls[name] as string),
        },
        files.map((f) => join(upload, f)),
        this.deps.push,
      );
      const body: Record<string, { sha256: string; size: number }> = {};
      for (const f of files) {
        const p = join(upload, f);
        body[f] = { sha256: await sha256File(p), size: (await stat(p)).size };
      }
      const r = await this.api.call('POST', `/api/render/composition-jobs/${job.jobId}/complete`, {
        attempt: job.attempt,
        files: body,
      });
      const stale = r.json?.status === 'stale';
      this.log(
        stale
          ? `composition worker: composition job ${job.jobId} stale (the post changed meanwhile; composed again later)`
          : `composition worker: composition job ${job.jobId} done (${((this.now() - started) / 1000).toFixed(1)}s)`,
      );
      return stale ? 'stale' : 'done';
    } catch (err) {
      // a 409 from complete or from an upload: the lease went to another attempt, nothing to report
      const conflict =
        (err instanceof HttpFailure && err.status === 409) ||
        (err instanceof Error && /^push of \S+ refused: HTTP 409\b/.test(err.message));
      if (lost || conflict) {
        this.log(`composition worker: composition job ${job.jobId} lost its lease`);
        return 'lost';
      }
      const message = this.failMessage(err);
      this.log(`composition worker: composition job ${job.jobId} failed: ${message}`);
      await this.fail(job, message);
      return 'failed';
    } finally {
      clearInterval(beat);
      await rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private failMessage(err: unknown): string {
    if (err instanceof InvalidOutput) return `invalid_output: ${err.message}`;
    const m = err instanceof Error ? err.message : String(err);
    if (err instanceof HttpFailure && err.status === 400) return `invalid_output: ${m}`;
    return `runtime: ${m}`;
  }

  async loop(stopping: () => boolean): Promise<void> {
    while (!stopping()) {
      let waitMs: number;
      try {
        ({ waitMs } = await this.tick());
      } catch (e) {
        // an unexpected error must never end the worker: the video and image loops run beside this one
        this.log(`composition off for now: ${(e as Error).message.slice(0, 300)}`);
        waitMs = COMPOSITION_ERROR_PAUSE_MS;
      }
      if (waitMs > 0 && !stopping()) await this.sleep(waitMs);
    }
  }
}
