import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type EncoderChoice, type GpuMutex, memoryGpuMutex } from '@aom/video';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RemoteRenderFn, RemoteWorker, type RemoteWorkerConfig } from '../src/video/remote-worker.ts';

/** The video side of the host GPU mutex: an NVENC render holds the GPU for the whole render; a CPU render never does. */

const RID = '5d1c3b2a-7e6f-4a1b-9c8d-0123456789ab';
const NVENC: EncoderChoice = { encoder: 'nvenc', reason: null, bin: '/opt/ffmpeg-gpu/bin/ffmpeg' };
const CPU: EncoderChoice = { encoder: 'cpu', reason: 'no GPU', bin: null };

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

/** A fake job API with one job. `lostLease` answers every heartbeat with 409 (another worker has the job). */
function api(o: { lostLease?: boolean } = {}) {
  const calls: string[] = [];
  let claimed = false;
  const fetchFake = (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u.replace('https://render.example.com', ''));
    if (u.endsWith('/claim')) {
      if (claimed) return new Response(null, { status: 204 });
      claimed = true;
      return json({
        renderId: RID,
        attempt: 1,
        leaseUntil: new Date(Date.now() + 600_000).toISOString(),
        inputUrl: `/api/render/jobs/${RID}/input?x=1`,
        uploadUrls: {},
      });
    }
    if (u.includes('/input')) return json({ renderId: RID, attempt: 1, script: {}, options: { label: 'x' } });
    if (u.endsWith('/heartbeat'))
      return o.lostLease
        ? json({ error: { code: 'lease_lost', message: 'the render belongs to another worker' } }, 409)
        : json({ leaseUntil: new Date(Date.now() + 600_000).toISOString() });
    if (u.endsWith('/complete')) return json({ status: 'rendered' });
    if (u.endsWith('/fail')) return json({ status: 'queued' });
    return json({ error: { code: 'nope', message: u } }, 404);
  }) as typeof fetch;
  return { calls, fetchFake };
}

/** Counts the video holds taken through the mutex. */
function counting(inner: GpuMutex) {
  const seen = { acquired: 0 };
  const mutex: GpuMutex = {
    ...inner,
    acquireVideo: async (a) => {
      seen.acquired++;
      return inner.acquireVideo(a);
    },
  };
  return { mutex, seen };
}

const empty = { artifacts: {}, durationSeconds: 1, bytes: 1 };
const until = async (cond: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};

let cfg: RemoteWorkerConfig;
beforeEach(() => {
  cfg = {
    serverUrl: 'https://render.example.com',
    token: 'aomv_0123456789abcdefghijklmnopqrstuvwxyzABCDEF',
    videoDir: mkdtempSync(join(tmpdir(), 'remote-worker-gpu-')),
    encodeThreads: undefined,
  };
});
afterEach(() => rmSync(cfg.videoDir, { recursive: true, force: true }));

function worker(o: {
  gpu: GpuMutex;
  render: RemoteRenderFn;
  detect?: EncoderChoice;
  lostLease?: boolean;
  lines?: string[];
}) {
  const { calls, fetchFake } = api({ lostLease: o.lostLease });
  const w = new RemoteWorker(cfg, {
    fetch: fetchFake,
    render: o.render,
    detect: async () => o.detect ?? NVENC,
    log: (l) => o.lines?.push(l),
    version: '2.0.0',
    heartbeatMs: 50,
    sleep: (ms) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 5))),
    gpu: o.gpu,
  });
  return { w, calls };
}

describe('encoder detection', () => {
  it('the NVENC test encode waits while the image model holds the GPU, and releases it afterwards', async () => {
    const gpu = memoryGpuMutex();
    const image = await gpu.tryAcquireImage();
    expect(image).not.toBeNull();
    const lines: string[] = [];
    const { w } = worker({ gpu, render: async () => empty, lines });
    let detected = false;
    const started = w.start().then((e) => {
      detected = true;
      return e;
    });
    await until(() => lines.includes('render worker: waiting for the GPU (image model in use)'));
    expect(detected).toBe(false);
    await image?.release();
    expect((await started).encoder).toBe('nvenc');
    expect(await gpu.videoWanted()).toBe(false);
    const after = await gpu.tryAcquireImage();
    expect(after).not.toBeNull();
    await after?.release();
  });
});

describe('an NVENC render holds the host GPU', () => {
  it('waits while the image side holds the GPU, renders after it lets go, and holds it during the render', async () => {
    const gpu = memoryGpuMutex();
    const lines: string[] = [];
    let rendering = false;
    let imageDuringRender: unknown = 'not checked';
    let gpuPassed: unknown;
    const { w } = worker({
      gpu,
      lines,
      render: async (_s, o) => {
        rendering = true;
        gpuPassed = o.gpu;
        imageDuringRender = await gpu.tryAcquireImage();
        return empty;
      },
    });
    await w.start();
    const image = await gpu.tryAcquireImage();
    expect(image).not.toBeNull();
    const tick = w.tick();
    await until(() => lines.includes('render worker: waiting for the GPU (image model in use)'));
    expect(rendering).toBe(false);
    // a video wants the GPU: the image side sees it (and would unload)
    expect(await gpu.videoWanted()).toBe(true);
    await image?.release();
    expect((await tick).outcome).toBe('rendered');
    expect(rendering).toBe(true);
    expect(gpuPassed).toEqual({ bin: NVENC.bin }); // the render still encodes on NVENC
    expect(imageDuringRender).toBeNull(); // the image model can not be loaded next to the render
  });

  it('releases the GPU after the render', async () => {
    const gpu = memoryGpuMutex();
    const { w } = worker({ gpu, render: async () => empty });
    await w.start();
    expect((await w.tick()).outcome).toBe('rendered');
    expect(await gpu.videoWanted()).toBe(false);
    const image = await gpu.tryAcquireImage();
    expect(image).not.toBeNull();
    await image?.release();
  });

  it('releases the GPU after a render failure, which is reported', async () => {
    const gpu = memoryGpuMutex();
    const { w, calls } = worker({
      gpu,
      render: async () => {
        throw new Error('chromium crashed');
      },
    });
    await w.start();
    expect((await w.tick()).outcome).toBe('failed');
    expect(calls).toContain(`/api/render/jobs/${RID}/fail`);
    expect(await gpu.videoWanted()).toBe(false);
    const image = await gpu.tryAcquireImage();
    expect(image).not.toBeNull();
    await image?.release();
  });

  it('a lease lost while waiting for the GPU returns lost, renders nothing, reports nothing and lets go', async () => {
    const gpu = memoryGpuMutex();
    const lines: string[] = [];
    let rendered = false;
    const { w, calls } = worker({
      gpu,
      lines,
      lostLease: true,
      render: async () => {
        rendered = true;
        return empty;
      },
    });
    await w.start();
    const image = await gpu.tryAcquireImage();
    expect(image).not.toBeNull();
    expect((await w.tick()).outcome).toBe('lost');
    expect(rendered).toBe(false);
    expect(lines).toContain(`render worker: render ${RID} lost its lease while waiting for the GPU`);
    expect(calls.some((c) => c.endsWith('/fail') || c.endsWith('/complete'))).toBe(false);
    // the wait was withdrawn: the image side is no longer asked to yield
    expect(await gpu.videoWanted()).toBe(false);
    await image?.release();
    const again = await gpu.tryAcquireImage();
    expect(again).not.toBeNull();
    await again?.release();
  });
});

describe('a CPU render never takes the GPU', () => {
  it('renders at once while the image model holds the GPU, and never asks for it', async () => {
    const { mutex, seen } = counting(memoryGpuMutex());
    let gpuPassed: unknown = 'not called';
    const { w } = worker({
      gpu: mutex,
      detect: CPU,
      render: async (_s, o) => {
        gpuPassed = o.gpu;
        return empty;
      },
    });
    await w.start();
    const afterStart = seen.acquired;
    const image = await mutex.tryAcquireImage();
    expect(image).not.toBeNull();
    expect((await w.tick()).outcome).toBe('rendered');
    expect(gpuPassed).toBeNull();
    expect(seen.acquired).toBe(afterStart);
    await image?.release();
  });
});

describe('the video loop does not wait for the image side to start', () => {
  it('renders a video while the image start (weight download) is still pending', async () => {
    const { ImageWorker } = await import('../src/video/image-worker.ts');
    const { WorkerApi } = await import('../src/video/worker-api.ts');
    const { runWorkerLoops } = await import('../src/video/remote-worker.ts');
    const gpu = memoryGpuMutex();
    let finishDownload!: () => void;
    const download = new Promise<void>((r) => (finishDownload = r));
    let rendered = false;
    const { w } = worker({
      gpu,
      render: async () => {
        rendered = true;
        return empty;
      },
    });
    await w.start();
    const imageCalls: string[] = [];
    const image = new ImageWorker(
      new WorkerApi(cfg.serverUrl, cfg.token, '2.0.0', (async (url: string) => {
        imageCalls.push(String(url));
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch),
      {
        tryReserve: async () => true,
        releaseIfIdle: async () => {},
        unload: async () => {},
      } as never,
      { weightsDir: '/w', python: '/p', outRoot: cfg.videoDir },
      {
        checkIsolation: async () => ({ ok: true }),
        ensureWeights: () => download,
        sleep: async () => {
          await new Promise((r) => setTimeout(r, 5));
        },
        log: () => {},
      },
    );
    let stop = false;
    const loops = runWorkerLoops({ loop: (s) => w.loop(s) }, image, () => stop);
    await until(() => rendered);
    // the image side is still downloading: it has claimed nothing yet
    expect(imageCalls).toEqual([]);
    finishDownload();
    await until(() => imageCalls.some((u) => u.endsWith('/api/render/image-jobs/claim')));
    stop = true;
    await loops;
  });
});
