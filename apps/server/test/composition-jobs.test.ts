import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { COMPOSITION_BACKOFF_MS, COMPOSITION_JOB_LEASE_MS } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  blogStream,
  blogStreamVersion,
  compositionStatus,
  getPost,
  publishPost,
  rejectPost,
  revisePost,
  submitPost,
} from '../src/commands/blog.ts';
import { setGeneratedCover, storeCoverAsset } from '../src/commands/blog-cover.ts';
import { type ComposeFn, composeNext } from '../src/video/compose.ts';
import {
  claimCompositionJob,
  completeCompositionJob,
  compositionJobWatch,
  extendCompositionLease,
  failCompositionJob,
  failureUpdate,
  retryComposition,
} from '../src/video/composition-jobs.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { blogContent } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { coverImages } from './helpers/png.ts';

/** Composition jobs, the database side: one claim, one recording, one backoff for both paths. */

let t: TestApp;
let sa: { id: string; email: string; cookie: string };
let n = 0;
const slug = () => `cjob-${++n}-${Math.random().toString(36).slice(2, 6)}`;

function fakeCompose(seen: string[] = [], colour = 11): ComposeFn {
  return async (input, outDir) => {
    seen.push(input.headline);
    const imgs = coverImages([colour, 20, 30]);
    const files = {
      hero: join(outDir, 'h.png'),
      square: join(outDir, 's.png'),
      video: join(outDir, 'v.png'),
    };
    await writeFile(files.hero, imgs['1200x630']);
    await writeFile(files.square, imgs['1080x1080']);
    await writeFile(files.video, imgs['1280x720']);
    return { files, background: 'image', blockedRequests: 0 };
  };
}

async function withBackground(publish = true) {
  const { post } = await submitPost(t.app.ctx, blogContent(slug()), { userId: sa.id }, 'draft');
  if (publish) await publishPost(t.app.ctx, post.id, { userId: sa.id });
  const bg = await storeCoverAsset(t.app.ctx, coverImages([(n * 7) % 250, 60, 90]));
  await setGeneratedCover(
    t.app.ctx,
    post.id,
    { assetKey: bg, prompt: 'A quiet harbour', style: 'brand' },
    {},
  );
  return { post: await getPost(t.app.ctx, 'id', post.id), bg };
}

const rowOf = async (postId: string) =>
  (await q('SELECT * FROM composition_jobs WHERE post_id=$1', [postId]))[0];
const composedEvents = async (postId: string) =>
  (await t.app.ctx.store.read(blogStream(postId))).filter((e) => e.event.type === 'BlogPostCoverComposed');
const claim = (workerId: string | null = randomUUID()) =>
  claimCompositionJob(t.app.ctx, { workerId, urlExp: t.app.ctx.clock.now().getTime() + 600_000 });

beforeAll(async () => {
  t = await createTestApp();
  sa = await t.superAdminSession();
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  // nothing else waits: every earlier post is composed, the backoff starts again
  await q('DELETE FROM composition_job_files');
  await q('DELETE FROM composition_jobs');
  for (;;) if (!(await composeNext(t.app.ctx, { compose: fakeCompose() }))) break;
  await q('DELETE FROM composition_jobs');
});

describe('failureUpdate (the backoff rule)', () => {
  it('tries 1 and 2 retry at once; the 3rd waits an hour and starts the count again', () => {
    const now = new Date('2026-12-10T10:00:00Z');
    expect(failureUpdate(0, now)).toEqual({ status: 'retry', tries: 1, notBefore: now });
    expect(failureUpdate(1, now)).toEqual({ status: 'retry', tries: 2, notBefore: now });
    expect(failureUpdate(2, now)).toEqual({
      status: 'failed',
      tries: 0,
      notBefore: new Date(now.getTime() + COMPOSITION_BACKOFF_MS),
    });
  });
});

describe('claiming a composition job', () => {
  it('returns the post with its title, background and stream version; one running claim per post', async () => {
    const { post, bg } = await withBackground();
    const c = await claim();
    expect(c?.row).toMatchObject({
      post_id: post.id,
      title: post.title,
      background_key: bg,
      status: 'running',
      attempt: 1,
      tries: 0,
      stream_version: await blogStreamVersion(t.app.ctx.pool, post.id),
    });
    expect(c?.background.bytes).toBeGreaterThan(0);
    expect(c?.background.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect((await getPost(t.app.ctx, 'id', post.id)).composition).toEqual({
      state: 'running',
      error: null,
      retryAt: null,
    });
    // never claimed twice: the in-process step finds nothing while a worker holds it
    expect(await claim()).toBeUndefined();
    const seen: string[] = [];
    expect(await composeNext(t.app.ctx, { compose: fakeCompose(seen) })).toBe(false);
    expect(seen).toHaveLength(0);
  });

  it('never offers a stock-only post, a post with only a brief, or a rejected post', async () => {
    await submitPost(t.app.ctx, blogContent(slug()), { userId: sa.id }, 'draft');
    await submitPost(t.app.ctx, blogContent(slug()), { userId: sa.id }, 'draft', {
      artDirection: { subject: 'A lighthouse above a calm sea', mood: 'calm' },
    });
    const { post } = await withBackground(false);
    await rejectPost(t.app.ctx, { id: sa.id } as never, post.id, 'Not for us');
    expect(await claim()).toBeUndefined();
    expect((await getPost(t.app.ctx, 'id', post.id)).composition?.state).toBe('none');
  });

  it('an expired lease is released for another claim and counts as a try', async () => {
    const { post } = await withBackground();
    const first = await claim();
    t.clock.advance(COMPOSITION_JOB_LEASE_MS + 1_000);
    const again = await claim();
    expect(again?.row).toMatchObject({ post_id: post.id, attempt: 2, tries: 1, status: 'running' });
    expect(again?.row.job_id).not.toBe(first?.row.job_id);
  });

  it('a heartbeat extends the lease of the holder only, never past the attempt cap', async () => {
    await withBackground();
    const worker = randomUUID();
    const c = await claim(worker);
    const held = { jobId: c?.row.job_id, attempt: 1 };
    t.clock.advance(60_000);
    const until = await extendCompositionLease(t.app.ctx, held, worker);
    expect(
      Math.abs((until?.getTime() ?? 0) - (t.app.ctx.clock.now().getTime() + COMPOSITION_JOB_LEASE_MS)),
    ).toBeLessThan(1_000);
    expect(await extendCompositionLease(t.app.ctx, held, randomUUID())).toBeNull();
    expect(await extendCompositionLease(t.app.ctx, { ...held, attempt: 2 }, worker)).toBeNull();
    // beat until the hard cap: then refused
    for (let i = 0; i < 6; i++) {
      t.clock.advance(60_000);
      await extendCompositionLease(t.app.ctx, held, worker);
    }
    expect(await extendCompositionLease(t.app.ctx, held, worker)).toBeNull();
  });

  it('fail counts toward the backoff: 3 tries, then an hour; the post then shows failed with its reason', async () => {
    const { post } = await withBackground();
    const worker = randomUUID();
    for (let i = 1; i <= 3; i++) {
      const c = await claim(worker);
      expect(c?.row).toMatchObject({ post_id: post.id, attempt: i });
      // only the holder may fail it
      expect(
        await failCompositionJob(t.app.ctx, { jobId: c?.row.job_id, attempt: i }, randomUUID(), 'x'),
      ).toBeNull();
      const out = await failCompositionJob(
        t.app.ctx,
        { jobId: c?.row.job_id, attempt: i },
        worker,
        'runtime: no browser',
      );
      expect(out).toBe(i < 3 ? 'retry' : 'failed');
      if (i < 3)
        expect((await getPost(t.app.ctx, 'id', post.id)).composition).toEqual({
          state: 'queued',
          error: 'runtime: no browser',
          retryAt: null,
        });
    }
    expect(await claim(worker)).toBeUndefined();
    const status = (await getPost(t.app.ctx, 'id', post.id)).composition;
    expect(status).toMatchObject({ state: 'failed', error: 'runtime: no browser' });
    const wait = new Date(status?.retryAt as string).getTime() - t.app.ctx.clock.now().getTime();
    expect(Math.abs(wait - COMPOSITION_BACKOFF_MS)).toBeLessThan(1_000);
    t.clock.advance(COMPOSITION_BACKOFF_MS + 1);
    expect((await claim(worker))?.row).toMatchObject({ post_id: post.id, attempt: 4, tries: 0 });
  });

  it('a new title resets the backoff: the failed row of the old title does not hold back the new one', async () => {
    const { post } = await withBackground();
    for (let i = 1; i <= 3; i++) {
      const c = await claim(null);
      await failCompositionJob(t.app.ctx, { jobId: c?.row.job_id, attempt: i }, null, 'boom');
    }
    expect(await claim(null)).toBeUndefined();
    await revisePost(t.app.ctx, post.id, { title: `${post.title} again` }, { userId: sa.id });
    expect((await getPost(t.app.ctx, 'id', post.id)).composition?.state).toBe('queued');
    expect((await claim(null))?.row).toMatchObject({ title: `${post.title} again`, attempt: 1, tries: 0 });
  });

  it('a missing background counts as a failed try and the claim moves on to the next post', async () => {
    const a = await withBackground();
    const b = await withBackground();
    await q('DELETE FROM blog_cover_assets WHERE asset_key=$1', [a.bg]);
    const c = await claim();
    expect(c?.row.post_id).toBe(b.post.id);
    expect(await rowOf(a.post.id)).toMatchObject({
      status: 'retry',
      tries: 1,
      error: 'the background picture is not stored',
    });
  });
});

describe('completing a composition job', () => {
  it('records the three sizes with recordComposedCover and the stream version of the claim', async () => {
    const { post, bg } = await withBackground();
    const worker = randomUUID();
    const c = await claim(worker);
    const held = { jobId: c?.row.job_id, attempt: 1 };
    // another worker or attempt cannot complete it
    expect(await completeCompositionJob(t.app.ctx, held, randomUUID(), coverImages([1, 2, 3]))).toBeNull();
    expect(await completeCompositionJob(t.app.ctx, held, worker, coverImages([1, 2, 3]))).toBe('done');
    const events = await composedEvents(post.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.streamVersion).toBe((c?.row.stream_version as number) + 1);
    const p = await getPost(t.app.ctx, 'id', post.id);
    expect(p.composedCover).toMatchObject({ backgroundKey: bg, title: post.title });
    const key = p.composedCover?.assetKey;
    expect(
      (await q('SELECT size FROM blog_cover_assets WHERE asset_key=$1 ORDER BY size', [key])).map(
        (r) => r.size,
      ),
    ).toEqual(['1080x1080', '1200x630', '1280x720']);
    expect(p.composition).toEqual({ state: 'composed', error: null, retryAt: null });
    expect(await rowOf(post.id)).toMatchObject({ status: 'done', tries: 0 });
    // composed: nothing more to claim, and the lease is gone
    expect(await claim()).toBeUndefined();
  });

  it('stale: the post changed since the claim; closes without a try, nothing recorded, claimed again', async () => {
    const { post } = await withBackground();
    const worker = randomUUID();
    const c = await claim(worker);
    // one earlier failure of this title and background: stale must not add to it
    await q('UPDATE composition_jobs SET tries=1 WHERE post_id=$1', [post.id]);
    await revisePost(t.app.ctx, post.id, { summary: `${post.summary} Changed.` }, { userId: sa.id });
    const out = await completeCompositionJob(
      t.app.ctx,
      { jobId: c?.row.job_id, attempt: 1 },
      worker,
      coverImages([4, 5, 6]),
    );
    expect(out).toBe('stale');
    expect(await composedEvents(post.id)).toHaveLength(0);
    expect(await rowOf(post.id)).toMatchObject({ status: 'stale', tries: 1, error: null });
    expect((await getPost(t.app.ctx, 'id', post.id)).composition?.state).toBe('queued');
    const next = await claim(worker);
    expect(next?.row).toMatchObject({ post_id: post.id, attempt: 2, tries: 1 });
    expect(next?.row.stream_version).toBe(await blogStreamVersion(t.app.ctx.pool, post.id));
    expect(next?.row.stream_version).toBeGreaterThan(c?.row.stream_version as number);
  });

  it('stale after a title change: the old title is refused and the new one is composed', async () => {
    const { post } = await withBackground();
    const c = await claim(null);
    await revisePost(t.app.ctx, post.id, { title: `${post.title} new` }, { userId: sa.id });
    expect(
      await completeCompositionJob(t.app.ctx, { jobId: c?.row.job_id, attempt: 1 }, null, coverImages()),
    ).toBe('stale');
    expect(await composedEvents(post.id)).toHaveLength(0);
    const seen: string[] = [];
    expect(await composeNext(t.app.ctx, { compose: fakeCompose(seen) })).toBe(true);
    expect(seen).toEqual([`${post.title} new`]);
    expect((await getPost(t.app.ctx, 'id', post.id)).composedCover?.title).toBe(`${post.title} new`);
  });

  it('refused images count as a failed try', async () => {
    const { post } = await withBackground();
    const c = await claim(null);
    const bad = { ...coverImages(), '1080x1080': coverImages()['1200x630'] };
    await expect(
      completeCompositionJob(t.app.ctx, { jobId: c?.row.job_id, attempt: 1 }, null, bad),
    ).rejects.toThrow();
    expect(await rowOf(post.id)).toMatchObject({ status: 'retry', tries: 1 });
  });
});

describe('the in-process step uses the same job', () => {
  it('refuses a plain-background fallback as a failed try', async () => {
    const { post } = await withBackground();
    const plain: ComposeFn = async (input, outDir) => ({
      ...(await fakeCompose()(input, outDir)),
      background: 'plain',
    });
    expect(await composeNext(t.app.ctx, { compose: plain })).toBe(true);
    expect(await composedEvents(post.id)).toHaveLength(0);
    expect(await rowOf(post.id)).toMatchObject({
      status: 'retry',
      tries: 1,
      error: 'the background picture could not be read',
      worker_id: null,
    });
  });
});

describe('try again', () => {
  // a fresh session: earlier tests move the clock past a session's lifetime
  beforeEach(async () => {
    sa = await t.superAdminSession();
  });

  it('resets the backoff of a failed post so it is claimed at once', async () => {
    const { post } = await withBackground();
    for (let i = 1; i <= 3; i++) {
      const c = await claim(null);
      await failCompositionJob(t.app.ctx, { jobId: c?.row.job_id, attempt: i }, null, 'boom');
    }
    expect((await getPost(t.app.ctx, 'id', post.id)).composition?.state).toBe('failed');
    const r = await t.req('POST', `/api/platform/blog/posts/${post.id}/cover/compose/retry`, {
      cookie: sa.cookie,
    });
    expect(r.status).toBe(200);
    expect(r.body.composition).toEqual({ state: 'queued', error: null, retryAt: null });
    expect(await rowOf(post.id)).toMatchObject({ status: 'retry', tries: 0, not_before: null });
    expect((await claim(null))?.row.post_id).toBe(post.id);
  });

  it('409 nothing_to_compose for a stock-only post, 404 for an unknown post, refused without a session', async () => {
    const { post } = await submitPost(t.app.ctx, blogContent(slug()), { userId: sa.id }, 'draft');
    const r = await t.req('POST', `/api/platform/blog/posts/${post.id}/cover/compose/retry`, {
      cookie: sa.cookie,
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('nothing_to_compose');
    await expect(retryComposition(t.app.ctx, randomUUID())).rejects.toMatchObject({ status: 404 });
    const anon = await t.req('POST', `/api/platform/blog/posts/${post.id}/cover/compose/retry`, {});
    // platform routes do not exist for anyone but the platform admin
    expect([401, 403, 404]).toContain(anon.status);
  });
});

describe('compositionStatus', () => {
  const G = 'cd'.repeat(32);
  const base = {
    title: 'T',
    status: 'published',
    content: { coverImage: { defaultKey: 'ai-agents', generated: { assetKey: G } } },
    cover_composed: null,
  };
  const job = (o: object) => ({ title: 'T', background_key: G, error: null, not_before: null, ...o });

  it('maps every state', () => {
    expect(compositionStatus({ ...base, content: { coverImage: { defaultKey: 'ai-agents' } } }).state).toBe(
      'none',
    );
    expect(compositionStatus({ ...base, status: 'rejected' }).state).toBe('none');
    expect(
      compositionStatus({ ...base, cover_composed: { assetKey: G, backgroundKey: G, title: 'T' } }),
    ).toEqual({ state: 'composed', error: null, retryAt: null });
    expect(compositionStatus(base).state).toBe('queued');
    expect(compositionStatus({ ...base, composition_job: job({ status: 'running' }) }).state).toBe('running');
    expect(compositionStatus({ ...base, composition_job: job({ status: 'stale' }) }).state).toBe('queued');
    expect(compositionStatus({ ...base, composition_job: job({ status: 'retry', error: 'e' }) })).toEqual({
      state: 'queued',
      error: 'e',
      retryAt: null,
    });
    expect(
      compositionStatus({
        ...base,
        composition_job: job({ status: 'failed', error: 'e', not_before: '2026-12-10T11:00:00+00:00' }),
      }),
    ).toEqual({ state: 'failed', error: 'e', retryAt: '2026-12-10T11:00:00.000Z' });
    // a failed row of an old title: the new title is queued
    expect(
      compositionStatus({ ...base, composition_job: job({ status: 'failed', title: 'Old', error: 'e' }) })
        .state,
    ).toBe('queued');
  });
});

describe('the watch', () => {
  it('times out a running job without heartbeats and prunes staged files of finished jobs', async () => {
    const { post } = await withBackground();
    const c = await claim();
    await q(
      `INSERT INTO composition_job_files (job_id, name, attempt, claim_exp, sha256, bytes, data, created_at)
       VALUES ($1,'composed-1200x630.png',1,1,$2,1,'\\x00',now())`,
      [c?.row.job_id, 'ab'.repeat(32)],
    );
    t.clock.advance(COMPOSITION_JOB_LEASE_MS + 1_000);
    await compositionJobWatch(t.app.ctx);
    expect(await rowOf(post.id)).toMatchObject({ status: 'retry', tries: 1, error: 'timed out' });
    expect(await q('SELECT 1 FROM composition_job_files WHERE job_id=$1', [c?.row.job_id])).toHaveLength(0);
  });
});
