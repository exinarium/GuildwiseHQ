import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IMAGE_JOB_LEASE_MS, IMAGE_JOB_RETRY_WAIT_MS } from '@aom/shared';
import { type GpuMutex, ModelHost, memoryGpuMutex } from '@aom/video';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPost, submitPost } from '../src/commands/blog.ts';
import { publishServerVersion } from '../src/commands/video-posts.ts';
import type { Row } from '../src/db/sql.ts';
import { imageJobWatch } from '../src/video/image-jobs.ts';
import { ImageWorker } from '../src/video/image-worker.ts';
import { WorkerApi } from '../src/video/worker-api.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { blogContent } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { stubRuntime } from './helpers/image-runtime.ts';
import { cleanVideo, videoReady } from './helpers/render.ts';

/** The image loop of the remote worker against the real image job API, with a stub model runtime (no GPU). */

let t: TestApp;
let sa: { id: string; cookie: string };
let base: string;
let scratch: string;
let n = 0;

async function addWorker(name: string): Promise<string> {
  const r = await t.req('POST', '/api/platform/render-workers', { cookie: sa.cookie, body: { name } });
  expect(r.status).toBe(201);
  return r.body.token as string;
}
async function newPost(): Promise<string> {
  const slug = `imgw-${++n}-${Math.random().toString(36).slice(2, 6)}`;
  const { post } = await submitPost(t.app.ctx, blogContent(slug), { userId: sa.id }, 'draft');
  return post.id;
}
const jobOf = async (postId: string) =>
  (await q('SELECT * FROM image_jobs WHERE subject_id=$1 ORDER BY created_at DESC', [postId]))[0] as Row;

function imageWorker(
  token: string,
  runtime: ReturnType<typeof stubRuntime>,
  mutex: GpuMutex = memoryGpuMutex(),
  lines: string[] = [],
) {
  const host = new ModelHost({
    mutex,
    spawnRuntime: runtime.spawn,
    verify: async () => '/weights/sdxl',
    probe: { vram: async () => ({ usedMiB: 7000, totalMiB: 10240 }) },
    log: (l) => lines.push(l),
  });
  const w = new ImageWorker(
    new WorkerApi(base, token, '2.0.0'),
    host,
    { weightsDir: '/weights', python: '/venv/bin/python', outRoot: scratch },
    {
      checkIsolation: async () => ({ ok: true }),
      ensureWeights: async () => {},
      push: { sleep: async () => {}, backoffMs: [0] },
      log: (l) => lines.push(l),
    },
  );
  return { w, host, lines };
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'image-worker-api-'));
  t = await createTestApp({ env: { AOM_YOUTUBE_CLIENT_ID: 'cid', AOM_YOUTUBE_CLIENT_SECRET: 'csecret' } });
  const v = await videoReady(t);
  sa = { id: v.id, cookie: v.cookie };
  base = await t.app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  const s = await t.superAdminSession();
  sa = { id: s.id, cookie: s.cookie };
  await cleanVideo();
  await publishServerVersion(t.app.ctx, '2.0.0');
  await q('DELETE FROM image_job_files');
  await q('DELETE FROM image_jobs');
});

describe('image worker against the image job API', () => {
  it('claims, generates 4 candidates, uploads them with their SHA-256 and completes: the first is the cover', async () => {
    const token = await addWorker('devbox');
    const postId = await newPost();
    const runtime = stubRuntime();
    const { w, host, lines } = imageWorker(token, runtime);
    expect(await w.start()).toBe('ready');
    expect((await w.tick()).outcome).toBe('done');
    const job = await jobOf(postId);
    expect(job.status).toBe('done');
    const keys = job.result.assetKeys as string[];
    expect(keys).toHaveLength(4);
    const stored = await q('SELECT asset_key FROM blog_cover_assets WHERE asset_key = ANY($1::text[])', [
      keys,
    ]);
    expect(stored).toHaveLength(12);
    const post = await getPost(t.app.ctx, 'id', postId);
    expect(post.coverImage.generated).toMatchObject({ assetKey: keys[0], candidates: keys });
    // the model stays loaded for the next job; VRAM logged at load and after the job
    expect(host.state).toBe('loaded');
    expect(lines.some((l) => /^image model: loaded .+VRAM 7000\/10240 MiB used/.test(l))).toBe(true);
    expect(lines.some((l) => /4 candidates in .+VRAM 7000\/10240 MiB used/.test(l))).toBe(true);
    // the scratch copy is gone; the token never reaches the log
    expect(readdirSync(scratch)).toEqual([]);
    expect(lines.join('\n')).not.toContain(token);
    await host.unload('shutdown');
    expect(runtime.seen.stopped).toBe(1);
  });

  it('a lost lease: the late worker uploads nothing and reports nothing; another worker reclaims and completes', async () => {
    const tokenA = await addWorker('a');
    const tokenB = await addWorker('b');
    const postId = await newPost();
    // worker a is slow: its lease runs out and the watch puts the job back before a's result is ready
    const slow = stubRuntime({
      beforeResult: async () => {
        t.app.ctx.clock.advance(IMAGE_JOB_LEASE_MS + 1_000);
        await imageJobWatch(t.app.ctx);
      },
    });
    const a = imageWorker(tokenA, slow);
    await a.w.start();
    expect((await a.w.tick()).outcome).toBe('lost');
    expect(a.lines.some((l) => /lost its lease/.test(l))).toBe(true);
    let job = await jobOf(postId);
    expect(job).toMatchObject({ status: 'queued', attempts: 1 });
    expect(await q('SELECT 1 FROM image_job_files WHERE job_id=$1', [job.id])).toHaveLength(0);
    // the post still has its stock cover
    expect((await getPost(t.app.ctx, 'id', postId)).coverImage?.generated).toBeFalsy();
    await a.host.unload('shutdown');

    t.app.ctx.clock.advance(IMAGE_JOB_RETRY_WAIT_MS + 1_000);
    const b = imageWorker(tokenB, stubRuntime({ count: 3 }));
    await b.w.start();
    expect((await b.w.tick()).outcome).toBe('done');
    job = await jobOf(postId);
    expect(job).toMatchObject({ status: 'done', attempts: 2 });
    expect(job.result.assetKeys).toHaveLength(3);
    await b.host.unload('shutdown');
  });

  it('while a video holds the GPU the image job is not claimed; it is claimed once the video lets go', async () => {
    const token = await addWorker('devbox');
    const postId = await newPost();
    const mutex = memoryGpuMutex();
    const { w, host } = imageWorker(token, stubRuntime(), mutex);
    await w.start();
    const video = await mutex.acquireVideo();
    expect((await w.tick()).outcome).toBe('busy-gpu');
    expect((await jobOf(postId)).status).toBe('queued');
    await video.release();
    expect((await w.tick()).outcome).toBe('done');
    expect((await jobOf(postId)).status).toBe('done');
    await host.unload('shutdown');
  });
});
