import { createHash } from 'node:crypto';
import {
  type BlogContent,
  IMAGE_JOB_LEASE_MS,
  IMAGE_JOB_QUEUE_TTL_MS,
  IMAGE_JOB_RETRY_WAIT_MS,
  IMAGE_WEIGHTS_WAIT_MS,
} from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { blogStream, getPost, submitPost } from '../src/commands/blog.ts';
import { publishServerVersion } from '../src/commands/video-posts.ts';
import type { Row } from '../src/db/sql.ts';
import { withTx } from '../src/db/tx.ts';
import { blogProjectors } from '../src/projections/blog.ts';
import { claimImageJob, enqueueCoverJob, imageBriefFor, imageJobWatch } from '../src/video/image-jobs.ts';
import { claimRender } from '../src/video/render-jobs.ts';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { blogContent } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { designatePlatformTeam } from './helpers/platform-team.ts';
import { coverImages } from './helpers/png.ts';
import { approvedPost, cleanVideo, videoReady } from './helpers/render.ts';
import { ok } from './helpers/world.ts';

/** Image jobs: a queue of their own next to video renders (claim, lease, upload, complete, fail, Desk items). */

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

let t: TestApp;
let sa: { id: string; cookie: string };
let n = 0;
const slug = (p = 'img') => `${p}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
const admin = (method: string, url: string, body?: unknown) =>
  t.req(method, url, { cookie: sa.cookie, ...(body !== undefined ? { body } : {}) });

async function addWorker(name = 'devbox'): Promise<{ id: string; token: string }> {
  const r = await admin('POST', '/api/platform/render-workers', { name });
  expect(r.status).toBe(201);
  return { id: r.body.worker.id, token: r.body.token };
}
const call = (token: string | null, method: string, url: string, body?: unknown) =>
  t.app.inject({
    method: method as 'GET',
    url,
    headers: {
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
const claim = (token: string) => call(token, 'POST', '/api/render/image-jobs/claim', { version: '2.0.0' });
const upload = (token: string | null, url: string, body: Buffer, shaOf: Buffer = body) =>
  t.app.inject({
    method: 'PUT',
    url,
    payload: body,
    headers: {
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/octet-stream',
      'x-content-sha256': sha(shaOf),
      'x-worker-version': '2.0.0',
    },
  });
const heartbeat = (token: string, id: string, attempt: number) =>
  call(token, 'POST', `/api/render/image-jobs/${id}/heartbeat`, { attempt });
const fail = (token: string, id: string, body: Record<string, unknown>) =>
  call(token, 'POST', `/api/render/image-jobs/${id}/fail`, body);
const jobOf = async (postId: string) =>
  (await q('SELECT * FROM image_jobs WHERE subject_id=$1 ORDER BY created_at DESC', [postId]))[0] as Row;
const advance = (ms: number) => t.app.ctx.clock.advance(ms);

/** A new API-like post (a queued image job). */
async function newPost(over: Partial<BlogContent> = {}): Promise<string> {
  const { post } = await submitPost(t.app.ctx, blogContent(slug(), over), { userId: sa.id }, 'draft');
  return post.id;
}

const colours: Array<[number, number, number]> = [
  [200, 30, 30],
  [30, 200, 30],
  [30, 30, 200],
  [200, 200, 30],
];

/** Uploads `count` candidates of a claim; returns the complete body's files. */
async function uploadAll(
  token: string,
  job: { uploadUrls: Record<string, string> },
  count: number,
  seed = 0,
): Promise<Record<string, { sha256: string; size: number }>> {
  const files: Record<string, { sha256: string; size: number }> = {};
  for (let c = 1; c <= count; c++) {
    const imgs = coverImages(
      colours[(c - 1 + seed) % 4]?.map((x) => (x + seed * 7) % 256) as [number, number, number],
    );
    for (const [size, data] of Object.entries(imgs)) {
      const name = `c${c}-${size}.png`;
      const r = await upload(token, job.uploadUrls[name] as string, data);
      expect(r.statusCode, r.body).toBe(200);
      files[name] = { sha256: sha(data), size: data.length };
    }
  }
  return files;
}
const complete = (token: string, id: string, attempt: number, files: Record<string, unknown>) =>
  call(token, 'POST', `/api/render/image-jobs/${id}/complete`, { attempt, files });

/** Claims, uploads and completes the next job. */
async function runJob(token: string, count = 4, seed = 0) {
  const job = (await claim(token)).json();
  const files = await uploadAll(token, job, count, seed);
  const r = await complete(token, job.jobId, job.attempt, files);
  expect(r.statusCode, r.body).toBe(200);
  return { job, body: r.json() };
}

/** Fails the next job for good (both attempts). */
async function failForGood(token: string) {
  for (let i = 0; i < 2; i++) {
    const job = (await claim(token)).json();
    expect(
      (await fail(token, job.jobId, { attempt: job.attempt, message: 'CUDA out of memory' })).statusCode,
    ).toBe(200);
    advance(IMAGE_JOB_RETRY_WAIT_MS + 1_000);
  }
}

const deskItems = (subkind: string) =>
  q(`SELECT * FROM desk_items WHERE subkind=$1 ORDER BY created_at`, [subkind]);

let platformOrg: string;
let platformProject: string;

beforeAll(async () => {
  t = await createTestApp({
    env: { AOM_YOUTUBE_CLIENT_ID: 'cid', AOM_YOUTUBE_CLIENT_SECRET: 'csecret' },
  });
  const v = await videoReady(t);
  sa = { id: v.id, cookie: v.cookie };
  const owner = await t.userSession(uniqueEmail('platform-owner'));
  const p = await ok<any>(
    t.req('POST', '/api/projects', { cookie: owner.cookie, body: { key: 'PLI', name: 'Platform' } }),
    201,
  );
  platformOrg = owner.id;
  platformProject = p.project.id;
});
afterAll(async () => {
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
  await q(`DELETE FROM platform_settings WHERE key LIKE 'image_%' OR key LIKE 'video_alert:image%'`);
  await q(`DELETE FROM desk_items WHERE subkind IN ('image_jobs_failing','image_weights_refused')`);
});

describe('enqueue', () => {
  it('a new post gets one queued job with a derived brief; a second enqueue is a no-op', async () => {
    const id = await newPost({ title: 'Teams and "agents" at work' });
    const rowsOf = await q('SELECT * FROM image_jobs WHERE subject_id=$1', [id]);
    expect(rowsOf).toHaveLength(1);
    const j = rowsOf[0] as Row;
    expect(j).toMatchObject({ status: 'queued', candidates: 4, attempts: 0 });
    expect(j.brief.source).toBe('derived');
    expect(j.brief.prompt).toContain('Teams and agents at work');
    expect(j.brief.prompt).not.toContain('"');
    expect(await enqueueCoverJob(t.app.ctx, id)).toBeNull();
    expect(await q('SELECT 1 FROM image_jobs WHERE subject_id=$1', [id])).toHaveLength(1);
  });

  it('a hand-written post gets a job; a slug retry does not; a post with its own cover does not', async () => {
    const m = await ok<any>(
      admin('POST', '/api/platform/blog/manual', {
        title: 'My own article about agents',
        summary: 'A short summary of the article that is long enough.',
        bodyMarkdown: 'Hello **world**.',
        tags: [],
      }),
      201,
    );
    expect(await jobOf(m.id)).toBeDefined();
    const content = blogContent(slug());
    const first = await submitPost(t.app.ctx, content, { userId: sa.id }, 'draft');
    const again = await submitPost(t.app.ctx, content, { userId: sa.id }, 'draft');
    expect(again.created).toBe(false);
    expect(await q('SELECT 1 FROM image_jobs WHERE subject_id=$1', [first.post.id])).toHaveLength(1);
    // a post that comes with its own generated cover
    const { storeCoverAsset } = await import('../src/commands/blog-cover.ts');
    const key = await storeCoverAsset(t.app.ctx, coverImages([1, 2, 3]));
    const own = await submitPost(
      t.app.ctx,
      blogContent(slug(), {
        coverImage: {
          defaultKey: 'ai-agents',
          alt: 'Abstract agents at work',
          generated: { assetKey: key, prompt: 'own', style: 'brand' },
        },
      }),
      { userId: sa.id },
      'draft',
    );
    expect(await jobOf(own.post.id)).toBeUndefined();
  });

  it('a prompt without a picture is used as the brief (post_prompt)', () => {
    const c = blogContent('x') as BlogContent;
    const b = imageBriefFor({
      ...c,
      coverImage: { ...c.coverImage, generated: { prompt: 'A lighthouse at dusk', style: 'calm' } as never },
    });
    expect(b).toMatchObject({ source: 'post_prompt', prompt: 'A lighthouse at dusk', style: 'calm' });
    const d = imageBriefFor(c);
    expect(d.source).toBe('derived');
    expect(d.prompt.length).toBeLessThanOrEqual(2000);
    expect(d.style).toBe('brand');
  });

  it('an enqueue error never fails the post', async () => {
    const postId = await newPost();
    const failing = { query: () => Promise.reject(new Error('database down')) };
    const broken = Object.assign(Object.create(Object.getPrototypeOf(t.app.ctx)), t.app.ctx, {
      pool: failing,
    });
    expect(await enqueueCoverJob(broken, postId)).toBeNull();
    expect((await getPost(t.app.ctx, 'id', postId)).id).toBe(postId);
  });
});

describe('a queue of its own', () => {
  it('an image job is claimed at once while a video render is queued and another runs under the video lock', async () => {
    const w = await addWorker();
    await approvedPost(t, sa.cookie, 'img-q1');
    await approvedPost(t, sa.cookie, 'img-q2');
    // one render runs (live lease), one is queued
    expect(await claimRender(t.app.ctx, { leaseMs: 10 * 60_000, workerId: null })).toBeDefined();
    expect(await q(`SELECT 1 FROM video_renders WHERE status='queued'`)).not.toHaveLength(0);
    const postId = await newPost();
    // a separate session holds the video claim lock
    const holder = await t.app.ctx.pool.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(hashtext('video-render-claim'))`);
      const r = await Promise.race([
        claim(w.token),
        new Promise<null>((res) => setTimeout(() => res(null), 2_000)),
      ]);
      expect(r).not.toBeNull();
      expect(r?.statusCode).toBe(200);
      expect(r?.json().jobId).toBe((await jobOf(postId)).id);
    } finally {
      await holder.query(`SELECT pg_advisory_unlock(hashtext('video-render-claim'))`);
      holder.release();
    }
  });

  it('a held image claim lock never delays a video claim', async () => {
    await approvedPost(t, sa.cookie, 'img-q3');
    const holder = await t.app.ctx.pool.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(hashtext('image-job-claim'))`);
      const r = await Promise.race([
        claimRender(t.app.ctx, { leaseMs: 10 * 60_000, workerId: null }),
        new Promise<string>((res) => setTimeout(() => res('timeout'), 2_000)),
      ]);
      expect(r).not.toBe('timeout');
      expect(r).toBeDefined();
    } finally {
      await holder.query(`SELECT pg_advisory_unlock(hashtext('image-job-claim'))`);
      holder.release();
    }
  });

  it('the claim answers 204 when nothing waits, and 401 without a valid token', async () => {
    const w = await addWorker();
    expect((await claim(w.token)).statusCode).toBe(204);
    expect((await claim('aomv_nope')).statusCode).toBe(401);
  });
});

describe('lease, heartbeat and reclaim', () => {
  it('a lost lease is reclaimed by another worker and the first worker is refused', async () => {
    const a = await addWorker('a');
    const b = await addWorker('b');
    const postId = await newPost();
    const ja = (await claim(a.token)).json();
    expect(ja).toMatchObject({ attempt: 1, heartbeatMs: 30_000 });
    expect(ja.input).toMatchObject({ candidates: 4, style: 'brand' });
    expect(Object.keys(ja.uploadUrls)).toHaveLength(12);
    expect((await heartbeat(a.token, ja.jobId, 1)).statusCode).toBe(200);
    // a's upload of one file works while it holds the job
    const early = await uploadAll(a.token, ja, 1);
    advance(IMAGE_JOB_LEASE_MS + 1_000);
    // after the lease, before anyone reclaims: a late result is refused already
    expect((await complete(a.token, ja.jobId, 1, early)).statusCode).toBe(409);
    // the watch times the attempt out; the retry wait starts then
    await imageJobWatch(t.app.ctx);
    expect((await jobOf(postId)).status).toBe('queued');
    advance(IMAGE_JOB_RETRY_WAIT_MS + 1_000);
    const jb = (await claim(b.token)).json();
    expect(jb).toMatchObject({ jobId: ja.jobId, attempt: 2 });
    expect((await heartbeat(a.token, ja.jobId, 1)).statusCode).toBe(409);
    const img = coverImages([9, 9, 9])['1200x630'];
    expect((await upload(a.token, ja.uploadUrls['c1-1200x630.png'], img)).statusCode).toBe(409);
    const files = await uploadAll(b.token, jb, 4);
    expect((await complete(a.token, ja.jobId, 1, files)).statusCode).toBe(409);
    expect((await complete(b.token, jb.jobId, 2, files)).statusCode).toBe(200);
    expect((await jobOf(postId)).status).toBe('done');
  });

  it('heartbeats extend the lease but never past the hard cap of an attempt', async () => {
    const w = await addWorker();
    await newPost();
    const j = (await claim(w.token)).json();
    for (let i = 0; i < 11; i++) {
      advance(30_000);
      expect((await heartbeat(w.token, j.jobId, 1)).statusCode).toBe(200);
    }
    advance(31_000);
    // 6 minutes after the claim
    expect((await heartbeat(w.token, j.jobId, 1)).statusCode).toBe(409);
  });

  it('a job nobody claims within 24 hours expires; the watch prunes staged files', async () => {
    const postId = await newPost();
    advance(IMAGE_JOB_QUEUE_TTL_MS + 1_000);
    await imageJobWatch(t.app.ctx);
    expect((await jobOf(postId)).status).toBe('expired');
    expect(await claimImageJob(t.app.ctx, { workerId: null, uploadExp: 1 })).toBeUndefined();
  });
});

describe('uploads', () => {
  it('checks the link, the holder, the hash and the slot', async () => {
    const w = await addWorker();
    const other = await addWorker('other');
    await newPost();
    const j = (await claim(w.token)).json();
    const url = j.uploadUrls['c1-1200x630.png'] as string;
    const img = coverImages([5, 6, 7])['1200x630'];
    expect((await upload(null, url, img)).statusCode).toBe(401);
    expect((await upload(w.token, url.replace(/sig=[^&]+/, 'sig=AAAA'), img)).statusCode).toBe(403);
    expect((await upload(other.token, url, img)).statusCode).toBe(409);
    expect((await upload(w.token, url, img, Buffer.from('x'))).statusCode).toBe(400);
    expect((await upload(w.token, url, img)).statusCode).toBe(200);
    const again = await upload(w.token, url, img);
    expect(again.json()).toMatchObject({ repeated: true });
    expect((await upload(w.token, url, coverImages([1, 1, 1])['1200x630'])).statusCode).toBe(409);
    const bad = url.replace('c1-1200x630.png', 'c9-1200x630.png');
    expect((await upload(w.token, bad, img)).statusCode).toBe(404);
    const big = Buffer.alloc(5 * 1024 * 1024 + 2048, 1);
    expect((await upload(w.token, url, big)).statusCode).toBe(413);
  });
});

describe('results', () => {
  it('4 candidates are stored as cover assets of the post and the first is picked', async () => {
    const w = await addWorker();
    const postId = await newPost();
    const { body } = await runJob(w.token, 4);
    expect(body).toMatchObject({ status: 'done', candidates: 4, picked: true });
    const j = await jobOf(postId);
    const keys = j.result.assetKeys as string[];
    expect(keys).toHaveLength(4);
    const stored = await q('SELECT asset_key FROM blog_cover_assets WHERE asset_key = ANY($1::text[])', [
      keys,
    ]);
    expect(stored).toHaveLength(12);
    const post = await getPost(t.app.ctx, 'id', postId);
    expect(post.coverImage.generated).toMatchObject({ assetKey: keys[0], candidates: keys, style: 'brand' });
    expect(await q('SELECT 1 FROM image_job_files WHERE job_id=$1', [j.id])).toHaveLength(0);
  });

  it('3 candidates are accepted; 2, a gap or a missing size are refused', async () => {
    const w = await addWorker();
    await newPost();
    const j = (await claim(w.token)).json();
    const files = await uploadAll(w.token, j, 3, 1);
    const two = Object.fromEntries(Object.entries(files).filter(([k]) => !k.startsWith('c3')));
    expect((await complete(w.token, j.jobId, 1, two)).statusCode).toBe(400);
    const gap = Object.fromEntries(
      Object.entries(files).map(([k, v]) => [k.startsWith('c3') ? k.replace('c3', 'c4') : k, v]),
    );
    expect((await complete(w.token, j.jobId, 1, gap)).statusCode).toBe(400);
    const missing = { ...files };
    delete missing['c3-1080x1080.png'];
    expect((await complete(w.token, j.jobId, 1, missing)).statusCode).toBe(400);
    const r = await complete(w.token, j.jobId, 1, files);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ candidates: 3, picked: true });
  });

  it('a post that got a cover meanwhile keeps it; the assets are stored', async () => {
    const w = await addWorker();
    const postId = await newPost();
    const j = (await claim(w.token)).json();
    const files = await uploadAll(w.token, j, 4, 2);
    const { setGeneratedCover, storeCoverAsset } = await import('../src/commands/blog-cover.ts');
    const key = await storeCoverAsset(t.app.ctx, coverImages([77, 77, 77]));
    await setGeneratedCover(t.app.ctx, postId, { assetKey: key, prompt: 'p', style: 's' }, {});
    const r = await complete(w.token, j.jobId, 1, files);
    expect(r.json()).toMatchObject({ status: 'done', picked: false });
    expect((await getPost(t.app.ctx, 'id', postId)).coverImage.generated?.assetKey).toBe(key);
  });
});

describe('failures and Desk items', () => {
  beforeEach(async () => {
    await designatePlatformTeam(t, platformOrg, platformProject);
  });

  it('a failed or timed-out job keeps the stock cover; 3 in a row raise exactly one item; a success closes it', async () => {
    const w = await addWorker();
    // job 1: fails twice
    const p1 = await newPost();
    await failForGood(w.token);
    expect((await jobOf(p1)).status).toBe('failed');
    expect((await getPost(t.app.ctx, 'id', p1)).coverImage.generated).toBeUndefined();
    expect(await deskItems('image_jobs_failing')).toHaveLength(0);
    // job 2: times out twice
    const p2 = await newPost();
    for (let i = 0; i < 2; i++) {
      expect((await claim(w.token)).statusCode).toBe(200);
      advance(IMAGE_JOB_LEASE_MS + 1_000);
      await imageJobWatch(t.app.ctx);
      advance(IMAGE_JOB_RETRY_WAIT_MS + 1_000);
    }
    expect((await jobOf(p2)).status).toBe('failed');
    expect(await deskItems('image_jobs_failing')).toHaveLength(0);
    // job 3: the item
    await newPost();
    await failForGood(w.token);
    const items = await deskItems('image_jobs_failing');
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe('Cover pictures could not be made for the last 3 posts');
    expect(String(items[0]?.body)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    const repeats = items[0]?.repeat_count;
    // job 4: no second item
    await newPost();
    await failForGood(w.token);
    const after = await deskItems('image_jobs_failing');
    expect(after).toHaveLength(1);
    expect(after[0]?.repeat_count).toBe(repeats);
    // a success: the streak resets and the item closes
    await newPost();
    await runJob(w.token, 3, 3);
    const closed = await deskItems('image_jobs_failing');
    expect(closed[0]?.status).not.toBe('open');
    // three more failures raise a new one
    for (let i = 0; i < 3; i++) {
      await newPost();
      await failForGood(w.token);
    }
    expect(await deskItems('image_jobs_failing')).toHaveLength(2);
  });

  it('a weight refusal raises one plain-language item per file and version; the attempt does not count', async () => {
    const w = await addWorker('gpu box');
    const postId = await newPost();
    const refuse = async (version: string) => {
      const j = (await claim(w.token)).json();
      const r = await fail(w.token, j.jobId, {
        attempt: j.attempt,
        message: '/var/cache/models/flux1-schnell-q8.gguf: sha256 abcdef0123 does not match',
        reason: 'weights_refused',
        weights: { file: 'flux1-schnell-q8.gguf', version },
      });
      expect(r.json()).toMatchObject({ status: 'waiting' });
      return j;
    };
    await refuse('2026-12');
    const j = await jobOf(postId);
    expect(j).toMatchObject({ status: 'queued', attempts: 0 });
    const wait = new Date(j.not_before).getTime() - t.app.ctx.clock.now().getTime();
    expect(Math.abs(wait - IMAGE_WEIGHTS_WAIT_MS)).toBeLessThan(5_000);
    let items = await deskItems('image_weights_refused');
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe('The picture model on gpu box failed its safety check');
    const text = `${items[0]?.title} ${items[0]?.body}`;
    expect(text).not.toMatch(/\/|[0-9a-f]{10,}|[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(text).toContain('2026-12');
    advance(IMAGE_WEIGHTS_WAIT_MS + 1_000);
    await refuse('2026-12');
    expect(await deskItems('image_weights_refused')).toHaveLength(1);
    advance(IMAGE_WEIGHTS_WAIT_MS + 1_000);
    await refuse('2027-01');
    items = await deskItems('image_weights_refused');
    expect(items).toHaveLength(2);
    // the streak is untouched
    expect(await q(`SELECT 1 FROM platform_settings WHERE key='image_jobs:failure_streak'`)).toHaveLength(0);
    expect(
      (await fail(w.token, j.id, { attempt: 1, message: 'x', reason: 'weights_refused' })).statusCode,
    ).toBe(400);
  });
});

describe('event sourcing', () => {
  it('a replay gives the same posts and leaves the job tables alone; a post without a job has no generated cover', async () => {
    const w = await addWorker();
    const plain = await newPost();
    await q('DELETE FROM image_jobs WHERE subject_id=$1', [plain]);
    const picked = await newPost();
    await runJob(w.token, 4, 1);
    const snap = async () =>
      q(
        'SELECT id, slug, content, status, content_hash, updated_at FROM blog_posts WHERE id = ANY($1::uuid[]) ORDER BY id',
        [[plain, picked]],
      );
    const before = await snap();
    const counts = async () => [
      (await q('SELECT count(*)::int AS c FROM image_jobs'))[0]?.c,
      (await q('SELECT count(*)::int AS c FROM blog_cover_assets'))[0]?.c,
    ];
    const c0 = await counts();
    for (const id of [plain, picked]) {
      const events = await t.app.ctx.store.read(blogStream(id));
      await withTx(t.app.ctx.pool, async (tx) => {
        await tx.query('DELETE FROM blog_posts WHERE id=$1', [id]);
        for (const e of events) await blogProjectors[e.event.type]?.(tx, e);
      });
    }
    expect(await snap()).toEqual(before);
    expect(await counts()).toEqual(c0);
    expect((await getPost(t.app.ctx, 'id', plain)).coverImage.generated).toBeUndefined();
    expect((await getPost(t.app.ctx, 'id', picked)).coverImage.generated?.assetKey).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('rate limits are shared with video', () => {
  it('video and image calls count against the same per-worker limit', async () => {
    const w = await addWorker();
    let last = 0;
    for (let i = 0; i < 121; i++) {
      const r =
        i % 2
          ? await claim(w.token)
          : await call(w.token, 'POST', '/api/render/jobs/claim', {
              version: '2.0.0',
              encoder: 'nvenc',
            });
      last = r.statusCode;
    }
    expect(last).toBe(429);
  });
});
