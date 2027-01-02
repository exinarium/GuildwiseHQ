import { runProcess } from '@aom/video';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RemoteRenderFn, RemoteWorker, type RemoteWorkerConfig } from '../src/video/remote-worker.ts';

/** The remote worker keeps heartbeating while its render step is busy, and tells when a heartbeat is late. */

const RID = '3cf8555f-6a34-4a52-9a4d-0123456789ab';
const cfg: RemoteWorkerConfig = {
  serverUrl: 'https://render.example.com',
  token: 'aomv_0123456789abcdefghijklmnopqrstuvwxyzABCDEF',
  videoDir: '/tmp/gwp5-heartbeat',
  encodeThreads: undefined,
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

/** A fake job API: claims once, records the time of every heartbeat. */
function api(now: () => number = Date.now) {
  const beats: number[] = [];
  let claimed = false;
  const fetchFake = (async (url: string | URL | Request) => {
    const u = String(url);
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
    if (u.endsWith('/heartbeat')) {
      beats.push(now());
      return json({ leaseUntil: new Date(Date.now() + 600_000).toISOString() });
    }
    if (u.endsWith('/complete')) return json({ status: 'rendered' });
    return json({ error: { code: 'nope', message: u } }, 404);
  }) as typeof fetch;
  return { beats, fetchFake };
}
const empty = { artifacts: {}, durationSeconds: 1, bytes: 1 };

afterEach(() => vi.useRealTimers());

describe('heartbeat during a busy render', () => {
  it('keeps flowing at the interval while the render step burns a CPU for much longer than the interval', async () => {
    const { beats, fetchFake } = api();
    const lines: string[] = [];
    let renderStarted = 0;
    const render: RemoteRenderFn = async () => {
      renderStarted = Date.now();
      // a real child process that saturates a CPU for 1.5 s, awaited without blocking the loop
      await runProcess(process.execPath, ['-e', 'const e=Date.now()+1500;while(Date.now()<e);']);
      return empty;
    };
    const w = new RemoteWorker(cfg, {
      fetch: fetchFake,
      render,
      log: (l) => lines.push(l),
      version: '2.0.0',
      heartbeatMs: 100,
    });
    expect((await w.tick()).outcome).toBe('rendered');
    expect(beats[0]).toBeLessThanOrEqual(renderStarted); // one beat right after the input, before the render
    expect(beats.length).toBeGreaterThanOrEqual(8);
    const gaps = beats.slice(1).map((b, i) => b - (beats[i] as number));
    expect(Math.max(...gaps)).toBeLessThan(300); // 3x the interval stands in for the 3-minute rule
    expect(lines.join('\n')).not.toContain('heartbeat delayed');
  });
});

describe('a late heartbeat is logged', () => {
  it('logs "heartbeat delayed <N>s" with the render and the step; an on-time beat logs nothing', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const { fetchFake } = api(() => clock);
    const lines: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let atVoice = false;
    const render: RemoteRenderFn = async (_s, o) => {
      o.onStep?.('voice');
      atVoice = true; // from here on the worker's step is 'voice'
      await hold;
      return empty;
    };
    const w = new RemoteWorker(cfg, {
      fetch: fetchFake,
      render,
      log: (l) => lines.push(l),
      version: '2.0.0',
      heartbeatMs: 60_000,
      now: () => clock,
    });
    const done = w.tick();
    // Before the render the worker does real file work (rm, mkdir) that no fake-timer advance waits for: wait until
    // the render has reported its step. vi.waitFor checks on real timers and moves the fake clock by 10 ms per check,
    // far below the 60 s beat.
    await vi.waitFor(
      () => {
        if (!atVoice) throw new Error('the render did not report step voice within 5 s');
      },
      { timeout: 5_000, interval: 10 },
    );
    await vi.advanceTimersByTimeAsync(0);
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000); // on time
    expect(lines.join('\n')).not.toContain('heartbeat delayed');
    clock += 200_000; // the loop was away for 200 s
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lines.join('\n')).toMatch(/heartbeat delayed 200s \(render 3cf8555f-.+, step voice\)/);
    release();
    await done;
  });
});
