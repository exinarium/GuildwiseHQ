import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type CandidateFiles,
  type GenerateRequest,
  ImageJobTimeout,
  IsolationRefused,
  type JobRequest,
  ModelHost,
  memoryGpuMutex,
  type RuntimeProcess,
  WeightsRefused,
} from '../src/index.ts';

const job: JobRequest = {
  prompt: 'calm abstract background',
  stylePrompt: 'brand colours',
  negativePrompt: '',
  count: 4,
  sizes: ['1200x630', '1080x1080', '1280x720'],
  outDir: '/tmp/out',
  label: 'job-1',
};

function fakeRuntime(events: string[], o: { hang?: boolean; net?: string } = {}) {
  let spawned = 0;
  const requests: GenerateRequest[] = [];
  const spawnRuntime = (): RuntimeProcess => {
    spawned++;
    events.push('runtime.spawn');
    return {
      hello: async () => ({ net: o.net ?? 'blocked' }),
      load: async () => {
        events.push('runtime.load');
        return { seconds: 1, vram: { allocatedMiB: 6950 } };
      },
      generate: (req, on) => {
        requests.push(req);
        if (o.hang) return new Promise(() => {});
        for (const [i] of req.seeds.entries()) {
          const files: Record<string, string> = {};
          for (const s of req.sizes) files[s] = `c${i + 1}-${s}.png`;
          on({ index: i + 1, files } satisfies CandidateFiles);
        }
        events.push('runtime.generated');
        return Promise.resolve({ truncated: false, vram: { peakMiB: 8930 } });
      },
      stop: async () => {
        events.push('runtime.stop');
      },
    };
  };
  return { spawnRuntime, spawned: () => spawned, requests };
}

const probe = { vram: async () => ({ usedMiB: 7312, totalMiB: 10240 }) };

describe('ModelHost', () => {
  let logs: string[];
  let events: string[];
  beforeEach(() => {
    logs = [];
    events = [];
  });
  afterEach(() => vi.useRealTimers());

  const host = (
    o: Partial<ConstructorParameters<typeof ModelHost>[0]> & { rt?: ReturnType<typeof fakeRuntime> },
  ) => {
    const rt = o.rt ?? fakeRuntime(events);
    const mutex = o.mutex ?? memoryGpuMutex();
    const h = new ModelHost({
      mutex,
      spawnRuntime: rt.spawnRuntime,
      verify: o.verify ?? (async () => '/cache/sdxl'),
      probe,
      idleUnloadMs: o.idleUnloadMs ?? 300_000,
      jobTimeoutMs: o.jobTimeoutMs ?? 180_000,
      log: (l) => {
        logs.push(l);
        if (l.includes('unloaded')) events.push('vram log (unload)');
      },
    });
    return { h, rt, mutex };
  };

  it('loads only while it holds the GPU; logs VRAM at load and after the job; uses the job prompts', async () => {
    const { h, rt, mutex } = host({});
    expect(await h.tryReserve()).toBe(true);
    expect(await mutex.tryAcquireImage()).toBeNull();
    const out = await h.generate(job, new AbortController().signal);
    expect(out).toHaveLength(4);
    expect(rt.requests[0]).toMatchObject({
      prompt: job.prompt,
      style: 'brand colours',
      negative: expect.stringContaining('text'),
      width: 1344,
      height: 768,
    });
    expect(rt.requests[0]?.seeds).toHaveLength(4);
    expect(logs[0]).toMatch(
      /^image model: loaded sdxl-base-1.0 in .*VRAM 7312\/10240 MiB used \(torch 6950 MiB\)$/,
    );
    expect(logs[1]).toMatch(/^image job job-1: 4 candidates in .*VRAM 7312\/10240 MiB used, peak 8930 MiB$/);
    for (const l of logs) expect(l).not.toContain(job.prompt);
    await h.unload('shutdown');
  });

  it('unloads after the idle time (not before), logs VRAM and releases the GPU; a new job resets the timer', async () => {
    vi.useFakeTimers();
    const { h, mutex } = host({ idleUnloadMs: 60_000 });
    await h.tryReserve();
    await h.generate(job, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(h.state).toBe('loaded');
    await h.generate(job, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(h.state).toBe('loaded');
    await vi.advanceTimersByTimeAsync(10_001);
    expect(h.state).toBe('free');
    expect(logs.at(-1)).toBe('image model: unloaded (idle 60s); VRAM 7312/10240 MiB used');
    const again = await mutex.tryAcquireImage();
    expect(again).not.toBeNull();
    await again?.release();
  });

  it('a video that wants the GPU waits until the model is unloaded (stop, then VRAM log, then the video)', async () => {
    const { h, mutex } = host({});
    await h.tryReserve();
    await h.generate(job, new AbortController().signal);
    const hold = await mutex.acquireVideo().then((x) => {
      events.push('video acquired');
      return x;
    });
    const order = events.filter((e) => ['runtime.stop', 'vram log (unload)', 'video acquired'].includes(e));
    expect(order).toEqual(['runtime.stop', 'vram log (unload)', 'video acquired']);
    expect(await h.tryReserve()).toBe(false);
    await hold.release();
  });

  it('while busy, the job finishes first and the model unloads before the video gets the GPU', async () => {
    const { h, mutex } = host({});
    await h.tryReserve();
    const running = h.generate(job, new AbortController().signal);
    const video = mutex.acquireVideo().then((x) => {
      events.push('video acquired');
      return x;
    });
    await running;
    const hold = await video;
    const i = (e: string) => events.indexOf(e);
    expect(i('runtime.generated')).toBeLessThan(i('runtime.stop'));
    expect(i('runtime.stop')).toBeLessThan(i('video acquired'));
    await hold.release();
  });

  it('a job that exceeds its timeout is aborted: the process ends, the GPU is released, ImageJobTimeout', async () => {
    vi.useFakeTimers();
    const rt = fakeRuntime(events, { hang: true });
    const { h, mutex } = host({ rt, jobTimeoutMs: 180_000 });
    await h.tryReserve();
    const p = h.generate(job, new AbortController().signal).catch((e) => e);
    await vi.advanceTimersByTimeAsync(180_001);
    expect(await p).toBeInstanceOf(ImageJobTimeout);
    expect(events).toContain('runtime.stop');
    expect(h.state).toBe('free');
    expect(logs.at(-1)).toMatch(/unloaded \(timeout\)/);
    const g = await mutex.tryAcquireImage();
    expect(g).not.toBeNull();
    await g?.release();
  });

  it('refused weights: the runtime is never started', async () => {
    const { h, rt } = host({
      verify: async () => {
        throw new WeightsRefused('unet/x.safetensors', 'a', 'b', 'load');
      },
    });
    await h.tryReserve();
    await expect(h.generate(job, new AbortController().signal)).rejects.toThrow(WeightsRefused);
    expect(rt.spawned()).toBe(0);
    expect(h.state).toBe('free');
  });

  it('a runtime whose hello does not say net:"blocked" is refused before it loads', async () => {
    const rt = fakeRuntime(events, { net: 'open' });
    const { h } = host({ rt });
    await h.tryReserve();
    await expect(h.generate(job, new AbortController().signal)).rejects.toThrow(IsolationRefused);
    expect(events).not.toContain('runtime.load');
    expect(events).toContain('runtime.stop');
  });

  it('a job that times out while the weights are verified never starts the model', async () => {
    vi.useFakeTimers();
    let finish: (dir: string) => void = () => {};
    const { h, rt, mutex } = host({
      jobTimeoutMs: 1_000,
      verify: () => new Promise<string>((r) => (finish = r)),
    });
    await h.tryReserve();
    const p = h.generate(job, new AbortController().signal).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await p).toBeInstanceOf(ImageJobTimeout);
    finish('/cache/sdxl');
    await vi.advanceTimersByTimeAsync(10);
    expect(rt.spawned()).toBe(0);
    expect(h.state).toBe('free');
    const g = await mutex.tryAcquireImage();
    expect(g).not.toBeNull();
    await g?.release();
  });

  it('a job aborted while the weights are verified never starts the model, even after a new reservation', async () => {
    let finish: (dir: string) => void = () => {};
    const verify = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => new Promise<string>((r) => (finish = r)));
    verify.mockImplementation(async () => '/cache/sdxl');
    const { h, rt } = host({ verify });
    await h.tryReserve();
    const ac = new AbortController();
    const p = h.generate(job, ac.signal).catch((e) => e);
    ac.abort();
    expect((await p).name).toBe('AbortError');
    expect(h.state).toBe('free');
    // the image side reserves again before the old verify finishes: the stale work still must not spawn
    expect(await h.tryReserve()).toBe(true);
    finish('/cache/sdxl');
    await new Promise((r) => setTimeout(r, 10));
    expect(rt.spawned()).toBe(0);
    expect(h.state).toBe('reserved');
    await h.releaseIfIdle();
    expect(h.state).toBe('free');
  });

  it('releaseIfIdle frees a reservation with no job', async () => {
    const { h, mutex } = host({});
    await h.tryReserve();
    await h.releaseIfIdle();
    const g = await mutex.tryAcquireImage();
    expect(g).not.toBeNull();
    await g?.release();
  });
});
