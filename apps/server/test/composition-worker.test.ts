import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BLOG_COVER_SIZES } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ComposeFn } from '../src/video/composition-render.ts';
import { CompositionWorker } from '../src/video/composition-worker.ts';
import { runWorkerLoops } from '../src/video/remote-worker.ts';
import { WorkerApi } from '../src/video/worker-api.ts';
import { coverImages, solidPng } from './helpers/png.ts';

/** The composition loop of the remote worker against a fake job API and a fake browser (no database). */

const TOKEN = 'aomv_0123456789abcdefghijklmnopqrstuvwxyzABCDEF';
const JOB = '1c9a4f0e-2a7b-4a53-9a1c-6f7f4c1a2b3d';
const BG = solidPng(1280, 720, [10, 20, 30]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function claimBody(o: { sha256?: string } = {}) {
  const uploadUrls: Record<string, string> = {};
  for (const s of BLOG_COVER_SIZES)
    uploadUrls[`composed-${s}.png`] =
      `/api/render/composition-uploads/${JOB}/composed-${s}.png?attempt=1&exp=1&sig=s`;
  return {
    jobId: JOB,
    attempt: 1,
    leaseUntil: new Date(Date.now() + 120_000).toISOString(),
    heartbeatMs: 30_000,
    input: {
      headline: 'Count connection slots before adding parallel test workers',
      kicker: 'New article',
      streamVersion: 7,
      background: {
        url: `/api/render/composition-jobs/${JOB}/background?attempt=1&exp=1&sig=s`,
        sha256: o.sha256 ?? sha(BG),
        bytes: BG.length,
      },
      sizes: [...BLOG_COVER_SIZES],
    },
    uploadUrls,
  };
}

interface Call {
  method: string;
  url: string;
  body: unknown;
  auth: string | null;
}

/** A fake job API: claim answers from `claims`, `answers` overrides any other path (by suffix). */
function fakeApi(claims: Array<object | null>, answers: Record<string, () => Response> = {}) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ method: init.method ?? 'GET', url, body, auth: headers.authorization ?? null });
    const path = new URL(url).pathname;
    for (const [suffix, answer] of Object.entries(answers)) if (path.endsWith(suffix)) return answer();
    if (path.endsWith('/claim')) {
      const c = claims.shift();
      return c ? new Response(JSON.stringify(c), { status: 200 }) : new Response(null, { status: 204 });
    }
    if (path.endsWith('/background')) return new Response(BG, { status: 200 });
    if (path.endsWith('/complete')) return new Response(JSON.stringify({ status: 'done' }), { status: 200 });
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  }) as unknown as typeof fetch;
  return { api: new WorkerApi('https://render.example.com', TOKEN, '2.0.0', f), fetch: f, calls };
}

function fakeCompose(seen: { calls: number; bg: Buffer[] }, o: { plain?: boolean } = {}): ComposeFn {
  return async (input, outDir) => {
    seen.calls++;
    const { readFile } = await import('node:fs/promises');
    seen.bg.push(await readFile(input.background as string));
    const imgs = coverImages([40, 50, 60]);
    const files = {
      hero: join(outDir, 'composed-1200x630.png'),
      square: join(outDir, 'composed-1080x1080.png'),
      video: join(outDir, 'composed-1280x720.png'),
    };
    await writeFile(files.hero, imgs['1200x630']);
    await writeFile(files.square, imgs['1080x1080']);
    await writeFile(files.video, imgs['1280x720']);
    return { files, background: o.plain ? 'plain' : 'image', blockedRequests: 0 };
  };
}

let out = '';
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), 'composition-worker-'));
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

function worker(api: ReturnType<typeof fakeApi>, compose: ComposeFn, lines: string[] = []) {
  return new CompositionWorker(
    api.api,
    { outRoot: out },
    {
      compose,
      fetch: api.fetch,
      push: { fetch: api.fetch, sleep: async () => {}, backoffMs: [0] },
      log: (l) => lines.push(l),
    },
  );
}

describe('composition worker', () => {
  it('one compose call (one browser launch), three PUTs with their sha256, then complete', async () => {
    const api = fakeApi([claimBody()]);
    const seen = { calls: 0, bg: [] as Buffer[] };
    const lines: string[] = [];
    expect((await worker(api, fakeCompose(seen), lines).tick()).outcome).toBe('done');
    expect(seen.calls).toBe(1);
    expect(seen.bg[0]?.equals(BG)).toBe(true);
    const bgCall = api.calls.find((c) => c.url.includes('/background'));
    expect(bgCall?.auth).toBe(`Bearer ${TOKEN}`);
    const puts = api.calls.filter((c) => c.method === 'PUT');
    expect(puts.map((c) => new URL(c.url).pathname).sort()).toEqual(
      BLOG_COVER_SIZES.map((s) => `/api/render/composition-uploads/${JOB}/composed-${s}.png`).sort(),
    );
    const complete = api.calls.find((c) => c.url.endsWith('/complete'));
    const imgs = coverImages([40, 50, 60]);
    expect(complete?.body).toEqual({
      attempt: 1,
      files: Object.fromEntries(
        BLOG_COVER_SIZES.map((s) => [`composed-${s}.png`, { sha256: sha(imgs[s]), size: imgs[s].length }]),
      ),
    });
    expect(api.calls.some((c) => c.url.endsWith('/fail'))).toBe(false);
    expect(readdirSync(out)).toEqual([]);
    expect(lines.join('\n')).not.toContain(TOKEN);
  });

  it('a stale answer from complete is not a failure', async () => {
    const api = fakeApi([claimBody()], {
      '/complete': () => new Response(JSON.stringify({ status: 'stale' }), { status: 200 }),
    });
    expect((await worker(api, fakeCompose({ calls: 0, bg: [] })).tick()).outcome).toBe('stale');
    expect(api.calls.some((c) => c.url.endsWith('/fail'))).toBe(false);
  });

  it('a render error calls fail with the reason and uploads nothing', async () => {
    const api = fakeApi([claimBody()]);
    const broken: ComposeFn = async () => {
      throw new Error('could not launch the browser');
    };
    expect((await worker(api, broken).tick()).outcome).toBe('failed');
    expect(api.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    const fail = api.calls.find((c) => c.url.endsWith('/fail'));
    expect(fail?.body).toEqual({ attempt: 1, message: 'runtime: could not launch the browser' });
    expect(readdirSync(out)).toEqual([]);
  });

  it('a plain-background fallback is refused: fail, nothing uploaded', async () => {
    const api = fakeApi([claimBody()]);
    expect((await worker(api, fakeCompose({ calls: 0, bg: [] }, { plain: true })).tick()).outcome).toBe(
      'failed',
    );
    expect(api.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(api.calls.find((c) => c.url.endsWith('/fail'))?.body).toEqual({
      attempt: 1,
      message: 'invalid_output: the background picture could not be read',
    });
  });

  it('a background that does not match its sha256 calls fail before anything is rendered', async () => {
    const api = fakeApi([claimBody({ sha256: 'ab'.repeat(32) })]);
    const seen = { calls: 0, bg: [] as Buffer[] };
    expect((await worker(api, fakeCompose(seen)).tick()).outcome).toBe('failed');
    expect(seen.calls).toBe(0);
    expect(
      (api.calls.find((c) => c.url.endsWith('/fail'))?.body as { message?: string } | undefined)?.message,
    ).toMatch(/sha256/);
  });

  it('a heartbeat 409 while rendering: lost, nothing uploaded, nothing reported', async () => {
    const api = fakeApi([{ ...claimBody(), heartbeatMs: 5 }], {
      '/heartbeat': () =>
        new Response(JSON.stringify({ error: { code: 'lease_lost', message: 'lost' } }), { status: 409 }),
    });
    const slow: ComposeFn = async (input, outDir) => {
      await new Promise((r) => setTimeout(r, 60));
      return fakeCompose({ calls: 0, bg: [] })(input, outDir);
    };
    expect((await worker(api, slow).tick()).outcome).toBe('lost');
    expect(api.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(api.calls.some((c) => c.url.endsWith('/fail') || c.url.endsWith('/complete'))).toBe(false);
  });

  it('a complete 409: lost, no fail', async () => {
    const api = fakeApi([claimBody()], {
      '/complete': () =>
        new Response(JSON.stringify({ error: { code: 'lease_lost', message: 'lost' } }), { status: 409 }),
    });
    expect((await worker(api, fakeCompose({ calls: 0, bg: [] })).tick()).outcome).toBe('lost');
    expect(api.calls.some((c) => c.url.endsWith('/fail'))).toBe(false);
  });

  it('an upload refused by the edge (413) is reported with fail', async () => {
    const api = fakeApi([claimBody()]);
    const push = (async (url: string, init: RequestInit) =>
      init.method === 'PUT'
        ? new Response('Request Entity Too Large', { status: 413 })
        : api.fetch(url, init)) as unknown as typeof fetch;
    const w = new CompositionWorker(
      api.api,
      { outRoot: out },
      {
        compose: fakeCompose({ calls: 0, bg: [] }),
        fetch: api.fetch,
        push: { fetch: push, sleep: async () => {}, backoffMs: [0] },
        log: () => {},
      },
    );
    expect((await w.tick()).outcome).toBe('failed');
    expect(
      (api.calls.find((c) => c.url.endsWith('/fail'))?.body as { message?: string } | undefined)?.message,
    ).toMatch(/HTTP 413/);
  });

  it('idle, outdated and a refused token wait as the image loop does', async () => {
    expect(await worker(fakeApi([null]), fakeCompose({ calls: 0, bg: [] })).tick()).toEqual({
      outcome: 'idle',
      waitMs: 15_000,
    });
    const outdated = fakeApi([], {
      '/claim': () =>
        new Response(JSON.stringify({ error: { code: 'worker_outdated', message: 'update' } }), {
          status: 409,
        }),
    });
    expect((await worker(outdated, fakeCompose({ calls: 0, bg: [] })).tick()).outcome).toBe('outdated');
    const refused = fakeApi([], { '/claim': () => new Response('{}', { status: 401 }) });
    expect((await worker(refused, fakeCompose({ calls: 0, bg: [] })).tick()).outcome).toBe('refused');
  });
});

describe('runWorkerLoops', () => {
  it('runs the composition loop beside the video and image loops', async () => {
    const ran: string[] = [];
    const loop = (name: string) => ({
      loop: async () => {
        ran.push(name);
      },
    });
    await runWorkerLoops(
      loop('video'),
      {
        run: async () => {
          ran.push('image');
        },
      },
      () => true,
      loop('composition'),
    );
    expect(ran.sort()).toEqual(['composition', 'image', 'video']);
    // without a composition loop it behaves as before
    ran.length = 0;
    await runWorkerLoops(loop('video'), null, () => true);
    expect(ran).toEqual(['video']);
  });
});
