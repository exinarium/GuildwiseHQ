import { createHash } from 'node:crypto';
import type { BlogContent, CoverState } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { blogStream, publishPost, submitPost } from '../src/commands/blog.ts';
import { setGeneratedCover, storeCoverAsset } from '../src/commands/blog-cover.ts';
import { publishServerVersion, videoPostStream } from '../src/commands/video-posts.ts';
import { withTx } from '../src/db/tx.ts';
import { blogProjectors } from '../src/projections/blog.ts';
import { videoPostProjectors } from '../src/projections/video-posts.ts';
import { thumbnailBackgroundFor } from '../src/video/thumbnail.ts';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { blogContent } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { coverImages } from './helpers/png.ts';
import { cleanVideo, LONG, videoReady } from './helpers/render.ts';
import { ok } from './helpers/world.ts';

/** The cover picker of the blog editor and the video review: state, choose, stock, regenerate; who may; replay. */

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

let t: TestApp;
let sa: { id: string; cookie: string };
let member: { cookie: string };
let n = 0;
let seed = 0;
const slug = (p = 'pick') => `${p}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
const as = (cookie: string, method: string, url: string, body?: unknown) =>
  t.req(method, url, { cookie, ...(body !== undefined ? { body } : {}) });
const admin = (method: string, url: string, body?: unknown) => as(sa.cookie, method, url, body);
const cover = (id: string, action = '') => `/api/platform/blog/posts/${id}/cover${action}`;
const thumb = (id: string, action = '') => `/api/platform/video/posts/${id}/thumbnail${action}`;
const state = async (url: string) => (await ok<CoverState>(admin('GET', url))) as CoverState;
const eventsOf = async (type: string, stream: string) =>
  q(`SELECT payload FROM events WHERE type=$1 AND stream_id=$2 ORDER BY seq`, [type, stream]);
const contentOf = async (id: string) =>
  (await q('SELECT content FROM blog_posts WHERE id=$1', [id]))[0]?.content as BlogContent;

/** A new stored picture (each call a different colour, so a different key). */
async function picture(): Promise<string> {
  seed++;
  return storeCoverAsset(t.app.ctx, coverImages([(seed * 37) % 256, (seed * 91) % 256, (seed * 13) % 256]));
}

/** A published post without image jobs (the automatic job is removed, so each test controls the requests). */
async function newPost(over: Partial<BlogContent> = {}) {
  const { post } = await submitPost(t.app.ctx, blogContent(slug(), over), { userId: sa.id }, 'draft');
  await publishPost(t.app.ctx, post.id, { userId: sa.id });
  await q('DELETE FROM image_jobs WHERE subject_id=$1', [post.id]);
  return post;
}

/** A published post with `count` generated pictures, the first in use. */
async function postWithPictures(count = 3) {
  const post = await newPost();
  const keys: string[] = [];
  for (let i = 0; i < count; i++) keys.push(await picture());
  await setGeneratedCover(
    t.app.ctx,
    post.id,
    { assetKey: keys[0] as string, prompt: 'A calm office', style: 'brand', candidates: keys },
    { userId: sa.id },
  );
  return { post, keys };
}

const blogCols = 'id, slug, content, title, status, content_hash, updated_at, published_at, cover_parked';
const blogRows = (ids: string[]) =>
  q(`SELECT ${blogCols} FROM blog_posts WHERE id = ANY($1::uuid[]) ORDER BY id`, [ids]);

/** Rebuilds the posts' rows from their own event streams with the blog projectors. */
async function replayPosts(ids: string[]) {
  for (const id of ids) {
    const events = await t.app.ctx.store.read(blogStream(id));
    await withTx(t.app.ctx.pool, async (tx) => {
      await tx.query('DELETE FROM blog_posts WHERE id=$1', [id]);
      for (const e of events) await blogProjectors[e.event.type]?.(tx, e);
    });
  }
}

const videoCols =
  'id, kind, format, ref, title, status, revision, script, meta, thumbnail_brief, thumbnail_choice';
const videoRows = (ids: string[]) =>
  q(`SELECT ${videoCols} FROM video_posts WHERE id = ANY($1::uuid[]) ORDER BY id`, [ids]);

async function replayVideos(ids: string[]) {
  for (const id of ids) {
    const events = await t.app.ctx.store.read(videoPostStream(id));
    await withTx(t.app.ctx.pool, async (tx) => {
      await tx.query('DELETE FROM video_posts WHERE id=$1', [id]);
      for (const e of events) await videoPostProjectors[e.event.type]?.(tx, e);
    });
  }
}

/** A long article video of a published post. */
async function articleVideo(ref: string): Promise<string> {
  const p = await ok<any>(
    admin('POST', '/api/platform/video/posts', {
      kind: 'article',
      format: 'long',
      ref,
      script: { ...LONG, kind: 'article', ref },
    }),
    201,
  );
  return p.id;
}

// ---- a render worker, to finish an image job the way the real one does

const call = (token: string, method: string, url: string, body?: unknown) =>
  t.app.inject({
    method: method as 'GET',
    url,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });

async function addWorker(): Promise<string> {
  const r = await admin('POST', '/api/platform/render-workers', { name: `picker-${++n}` });
  expect(r.status).toBe(201);
  return r.body.token;
}

/** Claims the next image job and completes it with `count` new pictures. */
async function runJob(token: string, count = 3) {
  const job = (await call(token, 'POST', '/api/render/image-jobs/claim', { version: '2.0.0' })).json();
  expect(job.jobId).toBeDefined();
  const files: Record<string, { sha256: string; size: number }> = {};
  for (let c = 1; c <= count; c++) {
    seed++;
    const imgs = coverImages([(seed * 53) % 256, (seed * 17) % 256, (seed * 101) % 256]);
    for (const [size, data] of Object.entries(imgs)) {
      const name = `c${c}-${size}.png`;
      const r = await t.app.inject({
        method: 'PUT',
        url: job.uploadUrls[name],
        payload: data,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          'x-content-sha256': sha(data),
          'x-worker-version': '2.0.0',
        },
      });
      expect(r.statusCode, r.body).toBe(200);
      files[name] = { sha256: sha(data), size: data.length };
    }
  }
  const done = await call(token, 'POST', `/api/render/image-jobs/${job.jobId}/complete`, {
    attempt: job.attempt,
    files,
  });
  expect(done.statusCode, done.body).toBe(200);
}

beforeAll(async () => {
  t = await createTestApp({
    env: { AOM_YOUTUBE_CLIENT_ID: 'cid', AOM_YOUTUBE_CLIENT_SECRET: 'csecret' },
  });
  const v = await videoReady(t);
  sa = { id: v.id, cookie: v.cookie };
  member = await t.userSession(uniqueEmail('picker-member'));
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  const s = await t.superAdminSession();
  sa = { id: s.id, cookie: s.cookie };
  member = await t.userSession(uniqueEmail('picker-member'));
  await cleanVideo();
  await publishServerVersion(t.app.ctx, '2.0.0');
  await q('DELETE FROM image_job_files');
  await q('DELETE FROM image_jobs');
});

describe('who may use the picker', () => {
  it('a signed-in user who is not a super admin gets 404 on every cover and thumbnail route; nothing changes', async () => {
    const { post, keys } = await postWithPictures(2);
    const ref = post.slug;
    const video = await articleVideo(ref);
    const before = await contentOf(post.id);
    const calls: Array<[string, string, unknown?]> = [
      ['GET', cover(post.id)],
      ['POST', cover(post.id, '/choose'), { assetKey: keys[1] }],
      ['POST', cover(post.id, '/stock'), { key: 'how-to' }],
      ['POST', cover(post.id, '/regenerate'), {}],
      ['GET', thumb(video)],
      ['POST', thumb(video, '/choose'), { assetKey: keys[1] }],
      ['POST', thumb(video, '/stock'), {}],
      ['POST', thumb(video, '/regenerate'), {}],
    ];
    for (const [method, url, body] of calls) {
      expect((await as(member.cookie, method, url, body)).status, `${method} ${url}`).toBe(404);
      const anon = await t.app.inject({
        method: method as 'GET',
        url,
        ...(body !== undefined ? { payload: body as object } : {}),
      });
      expect([401, 403, 404]).toContain(anon.statusCode);
    }
    expect(await contentOf(post.id)).toEqual(before);
    expect(await q('SELECT 1 FROM image_jobs')).toHaveLength(0);
    expect(
      (await q('SELECT thumbnail_choice FROM video_posts WHERE id=$1', [video]))[0]?.thumbnail_choice,
    ).toBeNull();
  });

  it('answers 404 for an unknown post or video', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    const key = await picture();
    for (const [method, url, body] of [
      ['GET', cover(id)],
      ['POST', cover(id, '/choose'), { assetKey: key }],
      ['POST', cover(id, '/stock'), { key: 'how-to' }],
      ['POST', cover(id, '/regenerate'), {}],
      ['GET', thumb(id)],
      ['POST', thumb(id, '/choose'), { assetKey: key }],
      ['POST', thumb(id, '/stock'), {}],
      ['POST', thumb(id, '/regenerate'), {}],
    ] as Array<[string, string, unknown?]>)
      expect((await admin(method, url, body)).status, `${method} ${url}`).toBe(404);
  });
});

describe('blog cover state', () => {
  it('a post without generated pictures shows its stock cover, no pictures and no requests', async () => {
    const post = await newPost();
    const s = await state(cover(post.id));
    expect(s).toEqual({
      inUse: { kind: 'stock', key: 'ai-agents' },
      stockKey: 'ai-agents',
      alt: expect.any(String),
      brief: null,
      candidates: [],
      requests: [],
      pending: false,
      sharedWith: null,
      rerenderNeeded: false,
    });
  });

  it('lists every picture with the one in use first, and public preview addresses only', async () => {
    const { post, keys } = await postWithPictures(3);
    const s = await state(cover(post.id));
    expect(s.inUse).toEqual({ kind: 'generated', assetKey: keys[0] });
    expect(s.candidates.map((c) => c.assetKey)).toEqual(keys);
    for (const c of s.candidates) expect(c.previewUrl).toBe(`/blog/cover/g/${c.assetKey}-1200x630.png`);
  });
});

describe('choose', () => {
  it('makes a picture the cover everywhere; a reload still shows it; the choice is an event', async () => {
    const { post, keys } = await postWithPictures(3);
    const s = await ok<CoverState>(admin('POST', cover(post.id, '/choose'), { assetKey: keys[2] }));
    expect(s.inUse).toEqual({ kind: 'generated', assetKey: keys[2] });
    expect(s.candidates.map((c) => c.assetKey).sort()).toEqual([...keys].sort());
    expect((await state(cover(post.id))).inUse).toEqual({ kind: 'generated', assetKey: keys[2] });
    const content = await contentOf(post.id);
    expect(content.coverImage?.generated?.assetKey).toBe(keys[2]);
    // the article hero, the card and og:image follow (setGeneratedCover's resolution)
    const gen = `http://aom.test/blog/cover/g/${keys[2]}-1200x630.png`;
    const article = (await t.app.inject({ method: 'GET', url: `/blog/${post.slug}` })).body;
    expect(article).toContain(`<meta property="og:image" content="${gen}">`);
    expect(article).toContain(`<img class="cover" src="${gen}"`);
    expect((await t.app.inject({ method: 'GET', url: '/blog' })).body).toContain(`<img src="${gen}"`);
    const chosen = await eventsOf('BlogPostCoverChosen', blogStream(post.id));
    expect(chosen.at(-1)?.payload.generated.assetKey).toBe(keys[2]);
  });

  it('refuses a picture that is not one of the post’s, and a malformed key', async () => {
    const { post } = await postWithPictures(2);
    const other = await picture();
    const r = await admin('POST', cover(post.id, '/choose'), { assetKey: other });
    expect([r.status, r.body.error?.code]).toEqual([400, 'unknown_candidate']);
    expect((await admin('POST', cover(post.id, '/choose'), { assetKey: 'nope' })).status).toBe(400);
    expect((await admin('POST', cover(post.id, '/choose'), { assetKey: other, x: 1 })).status).toBe(400);
  });
});

describe('use a stock cover instead', () => {
  it('switches to the stock cover, keeps the pictures to choose again, and the public pages follow', async () => {
    const { post, keys } = await postWithPictures(2);
    const s = await ok<CoverState>(admin('POST', cover(post.id, '/stock'), { key: 'how-to' }));
    expect(s.inUse).toEqual({ kind: 'stock', key: 'how-to' });
    expect(s.stockKey).toBe('how-to');
    expect(s.candidates.map((c) => c.assetKey)).toEqual(keys);
    const content = await contentOf(post.id);
    expect(content.coverImage?.defaultKey).toBe('how-to');
    expect(content.coverImage?.generated).toBeUndefined();
    const parked = (await q('SELECT cover_parked FROM blog_posts WHERE id=$1', [post.id]))[0]?.cover_parked;
    expect(parked.assetKey).toBe(keys[0]);
    const article = (await t.app.inject({ method: 'GET', url: `/blog/${post.slug}` })).body;
    expect(article).toContain('<meta property="og:image" content="http://aom.test/blog/cover/how-to.png">');
    const ev = await eventsOf('BlogPostStockCoverChosen', blogStream(post.id));
    expect(ev).toHaveLength(1);
    expect(ev[0]?.payload).toMatchObject({ postId: post.id, key: 'how-to', keep: null });

    // back to a picture, then the same stock key again is not a new event when nothing changes
    const back = await ok<CoverState>(admin('POST', cover(post.id, '/choose'), { assetKey: keys[1] }));
    expect(back.inUse).toEqual({ kind: 'generated', assetKey: keys[1] });
    await ok(admin('POST', cover(post.id, '/stock'), { key: 'how-to' }));
    await ok(admin('POST', cover(post.id, '/stock'), { key: 'how-to' }));
    expect(await eventsOf('BlogPostStockCoverChosen', blogStream(post.id))).toHaveLength(2);
  });

  it('keeps an art-direction brief on the post (keep set) and refuses an unknown stock key', async () => {
    const { post } = await postWithPictures(1);
    const brief = { subject: 'A lighthouse at dawn over calm water' };
    await q('DELETE FROM image_jobs WHERE subject_id=$1', [post.id]);
    // an edited brief is stored on the post
    expect((await admin('POST', cover(post.id, '/regenerate'), { brief })).status).toBe(202);
    const s = await ok<CoverState>(admin('POST', cover(post.id, '/stock'), { key: 'how-to' }));
    expect(s.brief).toEqual(brief);
    const ev = await eventsOf('BlogPostStockCoverChosen', blogStream(post.id));
    expect(ev[0]?.payload.keep).toMatchObject({ brief });
    const content = await contentOf(post.id);
    expect(content.coverImage?.generated).toMatchObject({ brief });
    expect(content.coverImage?.generated).not.toHaveProperty('assetKey');
    expect((await admin('POST', cover(post.id, '/stock'), { key: 'not-a-cover' })).status).toBe(400);
  });
});

describe('regenerate', () => {
  it('without a brief: queues one editor request; a second answers 409 while it is open', async () => {
    const { post, keys } = await postWithPictures(2);
    const r = await admin('POST', cover(post.id, '/regenerate'), {});
    expect(r.status).toBe(202);
    expect(r.body.pending).toBe(true);
    expect(r.body.requests).toEqual([
      expect.objectContaining({ status: 'queued', finishedAt: null, brief: null, added: 0 }),
    ]);
    // the pictures stay selectable meanwhile
    expect(r.body.candidates.map((c: { assetKey: string }) => c.assetKey)).toEqual(keys);
    const jobs = await q('SELECT brief FROM image_jobs WHERE subject_id=$1', [post.id]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.brief).toMatchObject({ source: 'editor', art: null });
    const again = await admin('POST', cover(post.id, '/regenerate'), {});
    expect([again.status, again.body.error?.code]).toEqual([409, 'already_generating']);
    const ev = await eventsOf('CoverRegenerationRequested', blogStream(post.id));
    expect(ev).toHaveLength(1);
    expect(ev[0]?.payload).toMatchObject({ subject: { kind: 'blog', id: post.id }, brief: null });
  });

  it('with an edited brief: the request carries it, the post keeps it, the dialog starts from it', async () => {
    const { post } = await postWithPictures(1);
    const brief = { subject: 'Paper boats on a quiet canal', mood: 'Calm and hopeful' };
    const r = await admin('POST', cover(post.id, '/regenerate'), { brief });
    expect(r.status).toBe(202);
    expect(r.body.brief).toEqual(brief);
    expect(r.body.requests[0]).toMatchObject({ status: 'queued', brief });
    const job = (await q('SELECT brief FROM image_jobs WHERE subject_id=$1', [post.id]))[0]?.brief;
    expect(job.art).toEqual(brief);
    expect(job.prompt).toContain('Paper boats on a quiet canal');
    expect((await contentOf(post.id)).coverImage?.generated?.brief).toEqual(brief);
  });

  it.each([
    [{ subject: 'ab' }, 'needs at least 3 characters'],
    [{ subject: 'x'.repeat(500) }, 'not valid plain text'],
    [{ subject: '<script>alert(1)</script>' }, 'not valid plain text'],
    [{ subject: 'A sign with big text on it' }, 'cannot show text, logos or people'],
    [{ mood: 'calm' }, 'What the picture shows'],
  ])('refuses the brief %j with a plain message and queues nothing', async (brief, message) => {
    const post = await newPost();
    const r = await admin('POST', cover(post.id, '/regenerate'), { brief });
    expect([r.status, r.body.error?.code]).toEqual([400, 'brief_not_allowed']);
    expect(r.body.error?.message).toContain(message);
    expect(await q('SELECT 1 FROM image_jobs WHERE subject_id=$1', [post.id])).toHaveLength(0);
    expect(await eventsOf('CoverRegenerationRequested', blogStream(post.id))).toHaveLength(0);
  });

  it('shows queued, generating, ready and failed in plain words; never the job error', async () => {
    const post = await newPost();
    await ok(admin('POST', cover(post.id, '/regenerate'), {}), 202);
    await q(`UPDATE image_jobs SET status='running' WHERE subject_id=$1`, [post.id]);
    expect((await state(cover(post.id))).requests[0]?.status).toBe('generating');
    await q(
      `UPDATE image_jobs SET status='failed', error='CUDA out of memory at model sdxl-turbo', finished_at=now()
        WHERE subject_id=$1`,
      [post.id],
    );
    const failed = await admin('GET', cover(post.id));
    expect(failed.body.requests[0]?.status).toBe('failed');
    expect(failed.body.pending).toBe(false);
    expect(JSON.stringify(failed.body)).not.toMatch(/CUDA|sdxl|jobId|"id"/);
    // try again: a new request after a failed one
    const again = await admin('POST', cover(post.id, '/regenerate'), {});
    expect(again.status).toBe(202);
    expect(again.body.requests.map((x: { status: string }) => x.status)).toEqual(['queued', 'failed']);
    await q(`UPDATE image_jobs SET status='expired' WHERE subject_id=$1 AND status='queued'`, [post.id]);
    expect((await state(cover(post.id))).requests.map((x) => x.status)).toEqual(['failed', 'failed']);
  });

  it('pictures from an editor request are offered, never picked: the cover in use stays', async () => {
    const { post, keys } = await postWithPictures(1);
    await ok(admin('POST', cover(post.id, '/regenerate'), {}), 202);
    const token = await addWorker();
    await runJob(token, 3);
    const s = await state(cover(post.id));
    expect(s.inUse).toEqual({ kind: 'generated', assetKey: keys[0] });
    expect(s.requests[0]).toMatchObject({ status: 'ready', added: 3 });
    expect(s.pending).toBe(false);
    expect(s.candidates).toHaveLength(4);
    // a new picture can be chosen
    const fresh = s.candidates.find((c) => c.assetKey !== keys[0])?.assetKey as string;
    const chosen = await ok<CoverState>(admin('POST', cover(post.id, '/choose'), { assetKey: fresh }));
    expect(chosen.inUse).toEqual({ kind: 'generated', assetKey: fresh });
  });

  it('an editor request on a post with a stock cover only does not pick either', async () => {
    const post = await newPost();
    await ok(admin('POST', cover(post.id, '/regenerate'), {}), 202);
    await runJob(await addWorker(), 3);
    const s = await state(cover(post.id));
    expect(s.inUse).toEqual({ kind: 'stock', key: 'ai-agents' });
    expect(s.candidates).toHaveLength(3);
    expect((await contentOf(post.id)).coverImage?.generated).toBeUndefined();
  });
});

describe('event sourcing', () => {
  it('a replay gives the same rows for posts made before the picker and after each picker action', async () => {
    const old = await newPost(); // no picker event at all
    const oldWithPictures = await postWithPictures(2); // a generated cover, no picker event
    const chosen = await postWithPictures(3);
    await ok(admin('POST', cover(chosen.post.id, '/choose'), { assetKey: chosen.keys[1] }));
    const stock = await postWithPictures(2);
    await ok(admin('POST', cover(stock.post.id, '/stock'), { key: 'how-to' }));
    const stockKeep = await postWithPictures(1);
    await ok(
      admin('POST', cover(stockKeep.post.id, '/regenerate'), { brief: { subject: 'A quiet harbour' } }),
      202,
    );
    await ok(admin('POST', cover(stockKeep.post.id, '/stock'), { key: 'how-to' }));
    const back = await postWithPictures(2);
    await ok(admin('POST', cover(back.post.id, '/stock'), { key: 'how-to' }));
    await ok(admin('POST', cover(back.post.id, '/choose'), { assetKey: back.keys[1] }));

    const ids = [
      old.id,
      oldWithPictures.post.id,
      chosen.post.id,
      stock.post.id,
      stockKeep.post.id,
      back.post.id,
    ];
    const before = await blogRows(ids);
    expect(before.find((r) => r.id === old.id)?.cover_parked).toBeNull();
    expect(before.find((r) => r.id === oldWithPictures.post.id)?.cover_parked).toBeNull();
    await replayPosts(ids);
    expect(await blogRows(ids)).toEqual(before);
  });

  it('a replay gives the same video rows, with and without a thumbnail choice', async () => {
    const plain = await articleVideo((await postWithPictures(2)).post.slug);
    const a = await postWithPictures(2);
    const picked = await articleVideo(a.post.slug);
    await ok(admin('POST', thumb(picked, '/choose'), { assetKey: a.keys[1] }));
    const template = await articleVideo((await postWithPictures(2)).post.slug);
    await ok(admin('POST', thumb(template, '/stock'), {}));
    const ids = [plain, picked, template];
    const before = await videoRows(ids);
    expect(before.find((r) => r.id === plain)?.thumbnail_choice).toBeNull();
    await replayVideos(ids);
    expect(await videoRows(ids)).toEqual(before);
  });
});

describe('video thumbnail', () => {
  it('a video that is not a long article video has no picker: empty state, choose refused', async () => {
    const p = await ok<any>(
      admin('POST', '/api/platform/video/posts', {
        kind: 'tutorial',
        format: 'long',
        ref: 'teams',
        script: { ...LONG, kind: 'tutorial', ref: 'teams' },
      }),
      201,
    );
    const s = await state(thumb(p.id));
    expect(s).toMatchObject({
      candidates: [],
      requests: [],
      pending: false,
      inUse: { kind: 'stock', key: 'template' },
    });
    const r = await admin('POST', thumb(p.id, '/stock'), {});
    expect([r.status, r.body.error?.code]).toEqual([400, 'no_thumbnail_choice']);
    expect((await admin('POST', thumb(p.id, '/regenerate'), {})).status).toBe(400);
  });

  it("offers the article's pictures, the article's cover in use until a choice; the render uses the choice", async () => {
    const { post, keys } = await postWithPictures(3);
    const id = await articleVideo(post.slug);
    const s = await state(thumb(id));
    expect(s.sharedWith).toBe(post.title);
    expect(s.alt).toBeNull();
    expect(s.inUse).toEqual({ kind: 'generated', assetKey: keys[0] });
    expect(s.candidates.map((c) => c.previewUrl)).toEqual(keys.map((k) => `/blog/cover/g/${k}-1280x720.png`));
    const row = async () => (await q('SELECT * FROM video_posts WHERE id=$1', [id]))[0];
    expect((await thumbnailBackgroundFor(t.app.ctx, await row()))?.assetKey).toBe(keys[0]);

    const chosen = await ok<CoverState>(admin('POST', thumb(id, '/choose'), { assetKey: keys[2] }));
    expect(chosen.inUse).toEqual({ kind: 'generated', assetKey: keys[2] });
    expect(chosen.rerenderNeeded).toBe(false);
    expect((await thumbnailBackgroundFor(t.app.ctx, await row()))?.assetKey).toBe(keys[2]);
    // the article's own cover is untouched
    expect((await contentOf(post.id)).coverImage?.generated?.assetKey).toBe(keys[0]);

    const template = await ok<CoverState>(admin('POST', thumb(id, '/stock'), {}));
    expect(template.inUse).toEqual({ kind: 'stock', key: 'template' });
    expect(await thumbnailBackgroundFor(t.app.ctx, await row())).toBeNull();
    // no render yet: no new revision
    expect(await eventsOf('VideoPostRevised', videoPostStream(id))).toHaveLength(0);
    const ev = await eventsOf('VideoThumbnailChosen', videoPostStream(id));
    expect(ev.map((e) => e.payload.choice)).toEqual([{ assetKey: keys[2] }, { template: true }]);

    // the same choice again is no event
    await ok(admin('POST', thumb(id, '/stock'), {}));
    expect(await eventsOf('VideoThumbnailChosen', videoPostStream(id))).toHaveLength(2);
    const unknown = await admin('POST', thumb(id, '/choose'), { assetKey: await picture() });
    expect([unknown.status, unknown.body.error?.code]).toEqual([400, 'unknown_candidate']);
  });

  it('a choice after a render moves the video to a new revision with the same script and meta', async () => {
    const { post, keys } = await postWithPictures(2);
    const id = await articleVideo(post.slug);
    const v = (await q('SELECT revision, script, meta FROM video_posts WHERE id=$1', [id]))[0] as {
      revision: number;
      script: unknown;
      meta: unknown;
    };
    await q(
      `INSERT INTO video_renders (id, post_id, revision, status, created_at, finished_at)
       VALUES (gen_random_uuid(), $1, $2, 'rendered', now(), now())`,
      [id, v.revision],
    );
    const s = await ok<CoverState>(admin('POST', thumb(id, '/choose'), { assetKey: keys[1] }));
    expect(s.inUse).toEqual({ kind: 'generated', assetKey: keys[1] });
    expect(s.rerenderNeeded).toBe(true);
    const revised = await eventsOf('VideoPostRevised', videoPostStream(id));
    expect(revised).toHaveLength(1);
    expect(revised[0]?.payload).toMatchObject({ postId: id, revision: v.revision + 1, rerender: true });
    const after = (await q('SELECT revision, script, meta FROM video_posts WHERE id=$1', [id]))[0];
    expect(after).toEqual({ ...v, revision: v.revision + 1 });
  });

  it('a purged or failed render does not count as a render', async () => {
    const { post, keys } = await postWithPictures(2);
    const id = await articleVideo(post.slug);
    const rev = (await q('SELECT revision FROM video_posts WHERE id=$1', [id]))[0]?.revision;
    await q(
      `INSERT INTO video_renders (id, post_id, revision, status, created_at, purged_at)
       VALUES (gen_random_uuid(), $1, $2, 'rendered', now(), now())`,
      [id, rev],
    );
    await ok(admin('POST', thumb(id, '/choose'), { assetKey: keys[1] }));
    expect(await eventsOf('VideoPostRevised', videoPostStream(id))).toHaveLength(0);
  });

  it('a remote render worker gets the chosen picture, or no background for the template, in its input', async () => {
    const token = await addWorker();
    /** Approves the video, lets the worker claim its render and returns the input's thumbnail background. */
    const remoteBackground = async (id: string) => {
      await ok(admin('POST', `/api/platform/video/posts/${id}/approve`));
      const claimed = await call(token, 'POST', '/api/render/jobs/claim', {
        version: '2.0.0',
        encoder: 'nvenc',
      });
      expect(claimed.statusCode).toBe(200);
      const job = claimed.json();
      const render = (await q('SELECT post_id FROM video_renders WHERE id=$1', [job.renderId]))[0];
      expect(render?.post_id).toBe(id);
      const input = await call(token, 'GET', job.inputUrl);
      expect(input.statusCode).toBe(200);
      const bg = input.json().options.thumbnailBackground;
      await q('DELETE FROM video_renders');
      return bg;
    };

    // (a) a chosen picture other than the article's cover
    const a = await postWithPictures(3);
    const picked = await articleVideo(a.post.slug);
    await ok(admin('POST', thumb(picked, '/choose'), { assetKey: a.keys[2] }));
    expect((await remoteBackground(picked))?.path).toBe(`/blog/cover/g/${a.keys[2]}-1280x720.png`);

    // (b) the template, although the article has a generated cover
    const b = await postWithPictures(2);
    const template = await articleVideo(b.post.slug);
    await ok(admin('POST', thumb(template, '/stock'), {}));
    expect(await remoteBackground(template)).toBeUndefined();
  });

  it('a scheduled (approved) video cannot change its thumbnail: 409', async () => {
    const { post, keys } = await postWithPictures(2);
    const id = await articleVideo(post.slug);
    await ok(admin('POST', `/api/platform/video/posts/${id}/approve`));
    const r = await admin('POST', thumb(id, '/choose'), { assetKey: keys[1] });
    expect([r.status, r.body.error?.code]).toEqual([409, 'already_approved']);
    expect((await admin('POST', thumb(id, '/stock'), {})).status).toBe(409);
    expect(await eventsOf('VideoThumbnailChosen', videoPostStream(id))).toHaveLength(0);
  });

  it("regenerate asks for new pictures of the article; the event is on the video's stream", async () => {
    const { post } = await postWithPictures(1);
    const id = await articleVideo(post.slug);
    const brief = { subject: 'A film reel beside a notebook' };
    const r = await admin('POST', thumb(id, '/regenerate'), { brief });
    expect(r.status).toBe(202);
    expect(r.body.pending).toBe(true);
    const job = (await q('SELECT subject_id, brief FROM image_jobs', []))[0];
    expect(job?.subject_id).toBe(post.id);
    expect(job?.brief.art).toEqual(brief);
    const ev = await eventsOf('CoverRegenerationRequested', videoPostStream(id));
    expect(ev[0]?.payload).toMatchObject({ subject: { kind: 'video', id }, blogPostId: post.id, brief });
    // a video's edited brief is not stored on the article
    expect((await contentOf(post.id)).coverImage?.generated?.brief).toBeUndefined();
    // the article's picker sees the same open request
    expect((await admin('POST', cover(post.id, '/regenerate'), {})).status).toBe(409);
  });
});
