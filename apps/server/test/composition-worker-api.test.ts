import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BLOG_COVER_ASSET, WORKER_VERSION_HEADER } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { blogStream, getPost, publishPost, revisePost, submitPost } from '../src/commands/blog.ts';
import { setGeneratedCover, storeCoverAsset } from '../src/commands/blog-cover.ts';
import { publishServerVersion } from '../src/commands/video-posts.ts';
import { type ComposeFn, composeNext } from '../src/video/compose.ts';
import { CompositionWorker } from '../src/video/composition-worker.ts';
import { WorkerApi } from '../src/video/worker-api.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { blogContent } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { coverImages } from './helpers/png.ts';

/** The composition loop of the remote worker against the real composition job API, with a fake browser. */

let t: TestApp;
let sa: { id: string; cookie: string };
let base: string;
let scratch: string;
let n = 0;

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function addWorker(name: string): Promise<string> {
  const r = await t.req('POST', '/api/platform/render-workers', { cookie: sa.cookie, body: { name } });
  expect(r.status).toBe(201);
  return r.body.token as string;
}

function fakeCompose(seen: Array<{ headline: string; kicker: string; bg: Buffer }> = []): ComposeFn {
  return async (input, outDir) => {
    const { readFile } = await import('node:fs/promises');
    seen.push({
      headline: input.headline,
      kicker: input.kicker,
      bg: await readFile(input.background as string),
    });
    const imgs = coverImages([200, 10, 10]);
    const files = {
      hero: join(outDir, 'composed-1200x630.png'),
      square: join(outDir, 'composed-1080x1080.png'),
      video: join(outDir, 'composed-1280x720.png'),
    };
    await writeFile(files.hero, imgs['1200x630']);
    await writeFile(files.square, imgs['1080x1080']);
    await writeFile(files.video, imgs['1280x720']);
    return { files, background: 'image', blockedRequests: 0 };
  };
}

async function withBackground() {
  const s = `cwapi-${++n}-${Math.random().toString(36).slice(2, 6)}`;
  const { post } = await submitPost(t.app.ctx, blogContent(s), { userId: sa.id }, 'draft');
  await publishPost(t.app.ctx, post.id, { userId: sa.id });
  const bg = await storeCoverAsset(t.app.ctx, coverImages([(n * 13) % 250, 99, 40]));
  await setGeneratedCover(t.app.ctx, post.id, { assetKey: bg, prompt: 'Calm hills', style: 'brand' }, {});
  return { post: await getPost(t.app.ctx, 'id', post.id), bg };
}

const call = (token: string | null, method: string, url: string, body?: unknown, version = '2.0.0') =>
  fetch(`${base}${url}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      [WORKER_VERSION_HEADER]: version,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const claimJob = async (token: string) => {
  const r = await call(token, 'POST', '/api/render/composition-jobs/claim', { version: '2.0.0' });
  expect(r.status).toBe(200);
  return (await r.json()) as {
    jobId: string;
    attempt: number;
    input: {
      headline: string;
      kicker: string;
      streamVersion: number;
      background: { url: string; sha256: string; bytes: number };
      sizes: string[];
    };
    uploadUrls: Record<string, string>;
  };
};
const put = (token: string, url: string, body: Buffer, digest = sha(body)) =>
  fetch(`${base}${url}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'x-content-sha256': digest,
      [WORKER_VERSION_HEADER]: '2.0.0',
    },
    body,
  });

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'composition-worker-api-'));
  t = await createTestApp();
  const s = await t.superAdminSession();
  sa = { id: s.id, cookie: s.cookie };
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
  await publishServerVersion(t.app.ctx, '2.0.0');
  await q('DELETE FROM composition_job_files');
  await q('DELETE FROM composition_jobs');
  // nothing else waits
  for (;;) if (!(await composeNext(t.app.ctx, { compose: fakeCompose() }))) break;
  await q('DELETE FROM composition_jobs');
});

describe('composition worker against the composition job API', () => {
  it('claims, fetches the background, renders once, uploads three PNGs and completes: the post is branded', async () => {
    const token = await addWorker('devbox');
    const { post, bg } = await withBackground();
    const seen: Array<{ headline: string; kicker: string; bg: Buffer }> = [];
    const lines: string[] = [];
    const w = new CompositionWorker(
      new WorkerApi(base, token, '2.0.0'),
      { outRoot: scratch },
      {
        compose: fakeCompose(seen),
        push: { sleep: async () => {}, backoffMs: [0] },
        log: (l) => lines.push(l),
      },
    );
    expect((await w.tick()).outcome).toBe('done');
    expect(seen).toHaveLength(1); // one compose call: one browser launch for the three sizes
    expect(seen[0]?.headline).toBe(post.title);
    expect(seen[0]?.kicker).toBe('New article');
    const stored = await q(`SELECT data FROM blog_cover_assets WHERE asset_key=$1 AND size='1280x720'`, [bg]);
    expect(seen[0]?.bg.equals(stored[0]?.data)).toBe(true);
    const p = await getPost(t.app.ctx, 'id', post.id);
    expect(p.composedCover).toMatchObject({ backgroundKey: bg, title: post.title });
    expect(p.composition?.state).toBe('composed');
    expect(p.squareImageUrl).toContain(`${p.composedCover?.assetKey}-1080x1080.png`);
    expect(readdirSync(scratch)).toEqual([]);
    expect(lines.join('\n')).not.toContain(token);
    expect(await q('SELECT 1 FROM composition_job_files')).toHaveLength(0);
    expect((await w.tick()).outcome).toBe('idle');
  });

  it('a render error is reported with fail and counts toward the backoff', async () => {
    const token = await addWorker('devbox');
    const { post } = await withBackground();
    const w = new CompositionWorker(
      new WorkerApi(base, token, '2.0.0'),
      { outRoot: scratch },
      {
        compose: async () => {
          throw new Error('chromium crashed');
        },
        log: () => {},
      },
    );
    expect((await w.tick()).outcome).toBe('failed');
    const row = (await q('SELECT * FROM composition_jobs WHERE post_id=$1', [post.id]))[0];
    expect(row).toMatchObject({ status: 'retry', tries: 1, error: 'runtime: chromium crashed' });
    expect((await getPost(t.app.ctx, 'id', post.id)).composition).toMatchObject({
      state: 'queued',
      error: 'runtime: chromium crashed',
    });
  });

  it('stale: the post changed while it was composed; complete answers 200 stale and it is claimed again', async () => {
    const token = await addWorker('devbox');
    const { post } = await withBackground();
    let first = true;
    const racing: ComposeFn = async (input, outDir) => {
      if (first) {
        first = false;
        await revisePost(t.app.ctx, post.id, { title: `${post.title} renamed` }, { userId: sa.id });
      }
      return fakeCompose()(input, outDir);
    };
    const w = new CompositionWorker(
      new WorkerApi(base, token, '2.0.0'),
      { outRoot: scratch },
      { compose: racing, push: { sleep: async () => {}, backoffMs: [0] }, log: () => {} },
    );
    expect((await w.tick()).outcome).toBe('stale');
    const events = (await t.app.ctx.store.read(blogStream(post.id))).filter(
      (e) => e.event.type === 'BlogPostCoverComposed',
    );
    expect(events).toHaveLength(0);
    expect((await q('SELECT status, tries FROM composition_jobs WHERE post_id=$1', [post.id]))[0]).toEqual({
      status: 'stale',
      tries: 0,
    });
    expect((await w.tick()).outcome).toBe('done');
    expect((await getPost(t.app.ctx, 'id', post.id)).composedCover?.title).toBe(`${post.title} renamed`);
  });
});

describe('the composition job routes', () => {
  it('claim: 401 without a token, 409 worker_outdated for an old worker, 204 when idle', async () => {
    const token = await addWorker('devbox');
    expect(
      (await call(null, 'POST', '/api/render/composition-jobs/claim', { version: '2.0.0' })).status,
    ).toBe(401);
    const old = await call(
      token,
      'POST',
      '/api/render/composition-jobs/claim',
      { version: '1.0.0' },
      '1.0.0',
    );
    expect(old.status).toBe(409);
    expect(((await old.json()) as { error: { code: string } }).error.code).toBe('worker_outdated');
    expect(
      (await call(token, 'POST', '/api/render/composition-jobs/claim', { version: '2.0.0' })).status,
    ).toBe(204);
  });

  it('claim body, background link, uploads under their own prefix, complete and its checks', async () => {
    const token = await addWorker('devbox');
    const other = await addWorker('other');
    const { post } = await withBackground();
    const job = await claimJob(token);
    expect(job.input.headline).toBe(post.title);
    expect(job.input.kicker).toBe('New article');
    expect(job.input.streamVersion).toBeGreaterThan(0);
    expect(job.input.sizes).toEqual(['1200x630', '1080x1080', '1280x720']);
    expect(Object.keys(job.uploadUrls).sort()).toEqual([
      'composed-1080x1080.png',
      'composed-1200x630.png',
      'composed-1280x720.png',
    ]);
    for (const u of Object.values(job.uploadUrls))
      expect(u.startsWith(`/api/render/composition-uploads/${job.jobId}/composed-`)).toBe(true);
    expect(job.input.background.url.startsWith(`/api/render/composition-jobs/${job.jobId}/background?`)).toBe(
      true,
    );

    // the background: bearer, signature and the lease holder are all needed
    const bgOk = await call(token, 'GET', job.input.background.url);
    expect(bgOk.status).toBe(200);
    expect(bgOk.headers.get('content-type')).toBe('image/png');
    const bgBytes = Buffer.from(await bgOk.arrayBuffer());
    expect(sha(bgBytes)).toBe(job.input.background.sha256);
    expect((await call(null, 'GET', job.input.background.url)).status).toBe(401);
    expect((await call(other, 'GET', job.input.background.url)).status).toBe(409);
    expect((await call(token, 'GET', job.input.background.url.replace(/sig=[^&]+/, 'sig=x'))).status).toBe(
      403,
    );

    // uploads
    const imgs = coverImages([1, 2, 3]);
    const heroUrl = job.uploadUrls['composed-1200x630.png'] as string;
    expect((await put(token, heroUrl.replace(/sig=[^&]+/, 'sig=bad'), imgs['1200x630'])).status).toBe(403);
    expect((await put(token, heroUrl, imgs['1200x630'], 'ab'.repeat(32))).status).toBe(400);
    const tooBig = Buffer.alloc(BLOG_COVER_ASSET.maxBytes + 1, 1);
    expect((await put(token, heroUrl, tooBig)).status).toBe(413);
    expect((await put(token, heroUrl, imgs['1200x630'])).status).toBe(200);
    const again = await put(token, heroUrl, imgs['1200x630']);
    expect(((await again.json()) as { repeated?: boolean }).repeated).toBe(true);
    // a link for another name is refused
    expect(
      (
        await put(
          token,
          heroUrl.replace('composed-1200x630.png', 'composed-1080x1080.png'),
          imgs['1080x1080'],
        )
      ).status,
    ).toBe(403);

    const files = {
      'composed-1200x630.png': { sha256: sha(imgs['1200x630']), size: imgs['1200x630'].length },
      'composed-1080x1080.png': { sha256: sha(imgs['1080x1080']), size: imgs['1080x1080'].length },
      'composed-1280x720.png': { sha256: sha(imgs['1280x720']), size: imgs['1280x720'].length },
    };
    const complete = (body: unknown, tk = token) =>
      call(tk, 'POST', `/api/render/composition-jobs/${job.jobId}/complete`, body);
    // the square and video were not uploaded yet
    expect((await complete({ attempt: 1, files })).status).toBe(400);
    expect(
      (await complete({ attempt: 1, files: { 'composed-1200x630.png': files['composed-1200x630.png'] } }))
        .status,
    ).toBe(400);
    expect(
      (await put(token, job.uploadUrls['composed-1080x1080.png'] as string, imgs['1080x1080'])).status,
    ).toBe(200);
    expect(
      (await put(token, job.uploadUrls['composed-1280x720.png'] as string, imgs['1280x720'])).status,
    ).toBe(200);
    expect((await complete({ attempt: 1, files }, other)).status).toBe(409);
    const done = await complete({ attempt: 1, files });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ status: 'done' });
    expect((await getPost(t.app.ctx, 'id', post.id)).composedCover?.title).toBe(post.title);
    // finished: heartbeat and fail answer lease_lost
    expect(
      (await call(token, 'POST', `/api/render/composition-jobs/${job.jobId}/heartbeat`, { attempt: 1 }))
        .status,
    ).toBe(409);
  });

  it('heartbeat extends the lease; fail answers retry; a link of an earlier claim is refused', async () => {
    const token = await addWorker('devbox');
    await withBackground();
    const job = await claimJob(token);
    const hb = await call(token, 'POST', `/api/render/composition-jobs/${job.jobId}/heartbeat`, {
      attempt: 1,
    });
    expect(hb.status).toBe(200);
    expect(((await hb.json()) as { leaseUntil: string }).leaseUntil).toMatch(/^\d{4}-/);
    const fail = await call(token, 'POST', `/api/render/composition-jobs/${job.jobId}/fail`, {
      attempt: 1,
      message: 'runtime: no browser',
    });
    expect(fail.status).toBe(200);
    expect(await fail.json()).toEqual({ status: 'retry' });
    // claimed again: a new job id; the old links no longer work
    const next = await claimJob(token);
    expect(next.jobId).not.toBe(job.jobId);
    expect(next.attempt).toBe(2);
    expect((await call(token, 'GET', job.input.background.url)).status).toBe(409);
  });
});
