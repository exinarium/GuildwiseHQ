import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BLOG_COVER_SIZES, ImageFailRequestSchema } from '@aom/shared';
import { ImageJobTimeout, ModelHost, memoryGpuMutex, WeightsRefused } from '@aom/video';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IMAGE_ERROR_PAUSE_MS, ImageWorker, imageWorkerConfig } from '../src/video/image-worker.ts';
import { WorkerApi } from '../src/video/worker-api.ts';

/** The image loop of the remote worker against a fake job API and a fake model host (no database, no GPU). */

const TOKEN = 'aomv_0123456789abcdefghijklmnopqrstuvwxyzABCDEF';
const JOB = '0b9a4f0e-2a7b-4a53-9a1c-6f7f4c1a2b3c';

function claimBody() {
  const uploadUrls: Record<string, string> = {};
  for (let n = 1; n <= 4; n++)
    for (const s of BLOG_COVER_SIZES)
      uploadUrls[`c${n}-${s}.png`] = `/api/render/image-jobs/${JOB}/files/c${n}-${s}.png`;
  return {
    jobId: JOB,
    attempt: 1,
    leaseUntil: new Date(Date.now() + 120_000).toISOString(),
    heartbeatMs: 30_000,
    input: {
      prompt: 'quiet abstract shapes',
      style: 'brand',
      stylePrompt: 'brand colours',
      negativePrompt: 'text',
      candidates: 4,
      sizes: [...BLOG_COVER_SIZES],
    },
    uploadUrls,
  };
}

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function fakeApi(claims: Array<object | null>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ method: init.method ?? 'GET', url, body });
    if (url.endsWith('/claim')) {
      const c = claims.shift();
      return c ? new Response(JSON.stringify(c), { status: 200 }) : new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  }) as unknown as typeof fetch;
  return { api: new WorkerApi('https://render.example.com', TOKEN, '1.0.0', f), calls };
}

type HostLike = Pick<ModelHost, 'tryReserve' | 'generate' | 'releaseIfIdle' | 'unload'>;
function fakeHost(o: { reserve?: boolean; generate?: HostLike['generate'] } = {}) {
  const seen = { reserve: 0, generate: 0, released: 0 };
  const host: HostLike = {
    tryReserve: async () => {
      seen.reserve++;
      return o.reserve ?? true;
    },
    generate: async (req, signal) => {
      seen.generate++;
      if (o.generate) return o.generate(req, signal);
      return [];
    },
    releaseIfIdle: async () => {
      seen.released++;
    },
    unload: async () => {},
  };
  return { host: host as ModelHost, seen };
}

let out = '';
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), 'image-worker-'));
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

const cfg = () => ({ weightsDir: '/cache', python: '/venv/bin/python', outRoot: out });
const ready = { checkIsolation: async () => ({ ok: true as const }), ensureWeights: async () => {} };

describe('configuration', () => {
  it('image jobs are off without AOM_IMAGE_WEIGHTS_DIR, and checked when set', () => {
    expect(imageWorkerConfig({})).toBeNull();
    expect(imageWorkerConfig({ AOM_IMAGE_WEIGHTS_DIR: '/srv/weights', AOM_VIDEO_HOME: '/v' })).toEqual({
      weightsDir: '/srv/weights',
      python: '/v/image-venv/bin/python',
      idleUnloadMs: 300_000,
      gpuLockFile: '/srv/weights/gpu.lock',
    });
    expect(() => imageWorkerConfig({ AOM_IMAGE_WEIGHTS_DIR: 'rel' })).toThrow(/absolute/);
    expect(() =>
      imageWorkerConfig({ AOM_IMAGE_WEIGHTS_DIR: '/w', AOM_IMAGE_IDLE_UNLOAD_SECONDS: '5' }),
    ).toThrow(/30 to 86400/);
  });
});

describe('ImageWorker', () => {
  it('a job that exceeds its timeout is reported failed (timeout:), with no upload and no complete', async () => {
    const { api, calls } = fakeApi([claimBody()]);
    const { host } = fakeHost({
      generate: async () => {
        throw new ImageJobTimeout(180_000);
      },
    });
    const w = new ImageWorker(api, host, cfg(), { ...ready, log: () => {} });
    expect(await w.start()).toBe('ready');
    expect((await w.tick()).outcome).toBe('failed');
    const fail = calls.find((c) => c.url.endsWith('/fail'));
    expect(fail?.body).toMatchObject({
      attempt: 1,
      reason: 'error',
      message: 'timeout: no result after 180 s',
    });
    expect(calls.some((c) => c.method === 'PUT' || c.url.endsWith('/complete'))).toBe(false);
  });

  it('weights refused during a job: fail with weights_refused, a plain file name and version, no digests; then paused', async () => {
    const { api, calls } = fakeApi([claimBody(), claimBody()]);
    const { host, seen } = fakeHost({
      generate: async () => {
        throw new WeightsRefused(
          'unet/diffusion_pytorch_model.fp16.safetensors',
          'e'.repeat(64),
          'f'.repeat(64),
          'load',
        );
      },
    });
    const w = new ImageWorker(api, host, cfg(), { ...ready, log: () => {} });
    await w.start();
    expect((await w.tick()).outcome).toBe('failed');
    const fail = calls.find((c) => c.url.endsWith('/fail'));
    expect(ImageFailRequestSchema.safeParse(fail?.body).success).toBe(true);
    expect(fail?.body).toMatchObject({
      reason: 'weights_refused',
      weights: { file: 'unet.diffusion_pytorch_model.fp16.safetensors' },
    });
    expect(JSON.stringify(fail?.body)).not.toMatch(/eeee|ffff/);
    expect((await w.tick()).outcome).toBe('paused');
    expect(seen.reserve).toBe(1);
  });

  it('weights refused at start: claims one job and fails it without reserving the GPU', async () => {
    const { api, calls } = fakeApi([null, claimBody()]);
    const { host, seen } = fakeHost();
    const w = new ImageWorker(api, host, cfg(), {
      checkIsolation: ready.checkIsolation,
      ensureWeights: async () => {
        throw new WeightsRefused('vae/config.json', 'a', 'b', 'download');
      },
      log: () => {},
    });
    expect(await w.start()).toBe('refused');
    expect((await w.tick()).outcome).toBe('paused'); // 204: nothing to report on yet, still pending
    expect(w.refusalPending).toBe(true);
    expect((await w.tick()).outcome).toBe('reported');
    const fail = calls.find((c) => c.url.endsWith('/fail'));
    expect(fail?.body).toMatchObject({ reason: 'weights_refused', weights: { file: 'vae.config.json' } });
    expect(seen.reserve).toBe(0);
    expect(seen.generate).toBe(0);
  });

  it('no network isolation: image jobs are off and nothing is claimed', async () => {
    const { api, calls } = fakeApi([claimBody()]);
    const { host } = fakeHost();
    const logs: string[] = [];
    const w = new ImageWorker(api, host, cfg(), {
      checkIsolation: async () => ({ ok: false, reason: 'PR_SET_SECCOMP failed' }),
      ensureWeights: async () => {},
      log: (l) => logs.push(l),
    });
    expect(await w.start()).toBe('off');
    expect((await w.tick()).outcome).toBe('paused');
    expect(calls).toHaveLength(0);
    expect(logs).toContain('image jobs off: no network isolation (PR_SET_SECCOMP failed)');
  });

  it('while a video holds or wants the GPU the image side claims nothing (busy-gpu)', async () => {
    const { api, calls } = fakeApi([claimBody()]);
    const { host } = fakeHost({ reserve: false });
    const w = new ImageWorker(api, host, cfg(), { ...ready, log: () => {} });
    await w.start();
    expect((await w.tick()).outcome).toBe('busy-gpu');
    expect(calls).toHaveLength(0);
  });

  it('an empty queue releases the reservation', async () => {
    const { api } = fakeApi([]);
    const { host, seen } = fakeHost();
    const w = new ImageWorker(api, host, cfg(), { ...ready, log: () => {} });
    await w.start();
    expect((await w.tick()).outcome).toBe('idle');
    expect(seen.released).toBe(1);
  });

  it('missing candidate files are invalid output: fail, never upload', async () => {
    const { api, calls } = fakeApi([claimBody()]);
    const { host } = fakeHost({
      generate: async () => [1, 2, 3].map((index) => ({ index, files: {} })),
    });
    const w = new ImageWorker(api, host, cfg(), { ...ready, log: () => {} });
    await w.start();
    expect((await w.tick()).outcome).toBe('failed');
    const fail = calls.find((c) => c.url.endsWith('/fail'));
    expect(fail?.body).toMatchObject({ message: expect.stringMatching(/^invalid_output: /) });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('a job refused before the model starts (wrong sizes) does not keep the GPU reserved', async () => {
    const body = { ...claimBody(), input: { ...claimBody().input, sizes: ['1200x630', '1080x1080'] } };
    const { api, calls } = fakeApi([body]);
    const mutex = memoryGpuMutex();
    const host = new ModelHost({
      mutex,
      spawnRuntime: () => {
        throw new Error('not used');
      },
      verify: async () => '/x',
      probe: { vram: async () => null },
      log: () => {},
    });
    const w = new ImageWorker(api, host, cfg(), { ...ready, log: () => {} });
    await w.start();
    expect((await w.tick()).outcome).toBe('failed');
    expect(calls.find((c) => c.url.endsWith('/fail'))?.body).toMatchObject({
      message: expect.stringMatching(/^invalid_output: the job asks for sizes/),
    });
    expect(host.state).toBe('free');
    // a video gets the GPU at once
    const video = await mutex.acquireVideo({ onWaiting: () => expect.fail('the video had to wait') });
    await video.release();
  });

  it('an upload refused with 409 (the lease went to another attempt) is lost: no fail, no complete', async () => {
    const { api, calls } = fakeApi([claimBody()]);
    const { host } = fakeHost({
      generate: async (req) => {
        const { coverPngs } = await import('./helpers/image-runtime.ts');
        return coverPngs(req.outDir, 3);
      },
    });
    const w = new ImageWorker(api, host, cfg(), {
      ...ready,
      log: () => {},
      push: {
        fetch: (async () => new Response('lease lost', { status: 409 })) as unknown as typeof fetch,
        sleep: async () => {},
        backoffMs: [0],
      },
    });
    await w.start();
    expect((await w.tick()).outcome).toBe('lost');
    expect(calls.some((c) => c.url.endsWith('/fail') || c.url.endsWith('/complete'))).toBe(false);
  });

  it('an image job is claimed while a video render holds no GPU (CPU encoder): real host, memory mutex', async () => {
    const { api, calls } = fakeApi([null]);
    const host = new ModelHost({
      mutex: memoryGpuMutex(),
      spawnRuntime: () => {
        throw new Error('not used');
      },
      verify: async () => '/x',
      probe: { vram: async () => null },
      log: () => {},
    });
    const w = new ImageWorker(api, host, cfg(), { ...ready, log: () => {} });
    await w.start();
    expect((await w.tick()).outcome).toBe('idle');
    expect(calls.filter((c) => c.url.endsWith('/api/render/image-jobs/claim'))).toHaveLength(1);
  });

  it('a GPU lock error in tryReserve does not end the loop: logged, paused, then claims again', async () => {
    const { api, calls } = fakeApi([null]);
    const { host, seen } = fakeHost();
    let reserves = 0;
    host.tryReserve = async () => {
      reserves++;
      if (reserves === 1) throw new Error('flock exited with code 2');
      return true;
    };
    const logs: string[] = [];
    const waits: number[] = [];
    const w = new ImageWorker(api, host, cfg(), {
      ...ready,
      log: (l) => logs.push(l),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    await w.start();
    await expect(w.loop(() => reserves >= 2)).resolves.toBeUndefined();
    expect(logs).toContain('image jobs off for now: flock exited with code 2');
    expect(waits[0]).toBe(IMAGE_ERROR_PAUSE_MS);
    expect(reserves).toBe(2);
    expect(calls.filter((c) => c.url.endsWith('/claim'))).toHaveLength(1);
    expect(seen.released).toBeGreaterThanOrEqual(1);
  });
});
