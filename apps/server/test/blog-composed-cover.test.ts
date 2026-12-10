import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { COVER_TARGETS } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { coverUrl, imageForNetwork, squareImageUrl } from '../src/blog/cover.ts';
import {
  blogStream,
  blogStreamVersion,
  coverRefOf,
  getPost,
  getPostRow,
  needsComposition,
  publishPost,
  revisePost,
  submitPost,
} from '../src/commands/blog.ts';
import {
  clearComposedCover,
  recordComposedCover,
  setGeneratedCover,
  storeCoverAsset,
} from '../src/commands/blog-cover.ts';
import { socialTick } from '../src/commands/social.ts';
import { withTx } from '../src/db/tx.ts';
import { blogProjectors } from '../src/projections/blog.ts';
import {
  COMPOSE_CANDIDATES_SQL,
  type ComposeFn,
  composeNext,
  resetComposeBackoff,
} from '../src/video/compose.ts';
import { instagramCoverKey, isCurrentComposedKey } from '../src/video/instagram-cover.ts';
import { videoTick } from '../src/video/sweep.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { blogContent, FakeSocial } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { coverImages, solidPng } from './helpers/png.ts';

const O = 'http://aom.test';
const C = 'ab'.repeat(32);
const G = 'cd'.repeat(32);

describe('the picture per network (imageForNetwork)', () => {
  const stock = { defaultKey: 'ai-agents' };
  const generated = { ...stock, generated: { assetKey: G } };
  const composed = { ...generated, composed: { assetKey: C } };

  it('coverUrl: composed > generated > stock; the stock URL is unchanged', () => {
    expect(coverUrl(O, stock)).toBe(`${O}/blog/cover/ai-agents.png`);
    expect(coverUrl(O, generated)).toBe(`${O}/blog/cover/g/${G}-1200x630.png`);
    expect(coverUrl(O, composed, '1280x720')).toBe(`${O}/blog/cover/g/${C}-1280x720.png`);
    // a bad key is never put in a URL
    expect(coverUrl(O, { ...stock, composed: { assetKey: '../x' } })).toBe(`${O}/blog/cover/ai-agents.png`);
  });

  it.each([
    ['stock', stock, 'stock', `${O}/blog/cover/ai-agents.png`],
    ['generated', generated, 'generated', `${O}/blog/cover/g/${G}-1200x630.png`],
    ['composed', composed, 'composed', `${O}/blog/cover/g/${C}-1200x630.png`],
  ])('a %s cover', (_n, cover, source, card) => {
    for (const t of ['blog', 'facebook', 'linkedin', 'x', 'bluesky'] as const)
      expect(imageForNetwork(O, cover, t)).toEqual({ target: t, source, size: '1200x630', url: card });
    // YouTube: the video's own thumbnail, whatever the cover (the render composes it with a short title)
    expect(imageForNetwork(O, cover, 'youtube')).toEqual({
      target: 'youtube',
      source: 'video',
      size: null,
      url: null,
    });
    // Instagram: video only, whatever the cover
    expect(imageForNetwork(O, cover, 'instagram')).toEqual({
      target: 'instagram',
      source: 'video',
      size: null,
      url: null,
    });
  });

  it('the square image is shown only for a branded cover', () => {
    expect(squareImageUrl('', composed)).toBe(`/blog/cover/g/${C}-1080x1080.png`);
    expect(squareImageUrl('', generated)).toBeNull();
    expect(COVER_TARGETS).toContain('instagram');
  });
});

let t: TestApp;
let sa: { id: string; email: string; cookie: string };
const fake = new FakeSocial();
let n = 0;
const slug = (p = 'composed') => `${p}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
const get = (url: string) => t.app.inject({ method: 'GET', url });
const postRows = () =>
  q(
    `SELECT id, slug, content, title, status, content_hash, updated_at, published_at, cover_composed
       FROM blog_posts ORDER BY id`,
  );
const composedEvents = async (postId: string) =>
  (await t.app.ctx.store.read(blogStream(postId))).filter((e) => e.event.type === 'BlogPostCoverComposed');

async function replayPost(postId: string) {
  const events = await t.app.ctx.store.read(blogStream(postId));
  await withTx(t.app.ctx.pool, async (tx) => {
    await tx.query('DELETE FROM blog_posts WHERE id=$1', [postId]);
    for (const e of events) await blogProjectors[e.event.type]?.(tx, e);
  });
}

async function publishWithBackground() {
  const { post } = await submitPost(t.app.ctx, blogContent(slug()), { userId: sa.id }, 'draft');
  await publishPost(t.app.ctx, post.id, { userId: sa.id });
  const bg = await storeCoverAsset(t.app.ctx, coverImages([n % 250, 120, 40]));
  await setGeneratedCover(t.app.ctx, post.id, { assetKey: bg, prompt: 'A calm office', style: 'brand' }, {});
  return { post: await getPost(t.app.ctx, 'id', post.id), bg };
}

/** A fake composition: three valid PNGs, recording what it was asked. */
function fakeCompose(
  seen: Array<{ headline: string; kicker: string; bg: Buffer | null }>,
  colour = 7,
): ComposeFn {
  return async (input, outDir) => {
    const { readFile } = await import('node:fs/promises');
    seen.push({
      headline: input.headline,
      kicker: input.kicker,
      bg: input.background ? await readFile(input.background) : null,
    });
    const imgs = coverImages([colour, 9, 9]);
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

beforeAll(async () => {
  t = await createTestApp();
  t.app.ctx.social = fake;
  sa = await t.superAdminSession();
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});
beforeEach(() => resetComposeBackoff(t.app.ctx));

describe('recording the branded image', () => {
  it('shows it as hero, og:image, twitter:image and in link cards; replay reproduces it', async () => {
    await t.req('PUT', '/api/platform/social/channels/facebook', {
      cookie: sa.cookie,
      body: { accountId: '12345', accountName: 'Guildwise HQ', accessToken: 'EAAB-token-for-composed-1234' },
    });
    const { post, bg } = await publishWithBackground();
    const pageBefore = (await get(`/blog/${post.slug}`)).body;
    const img = coverImages([3, 4, 5]);
    const done = await recordComposedCover(
      t.app.ctx,
      post.id,
      img,
      { backgroundKey: bg, title: post.title },
      {},
      await blogStreamVersion(t.app.ctx.pool, post.id),
    );
    const key = done.composedCover?.assetKey as string;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    const hero = `${O}/blog/cover/g/${key}-1200x630.png`;
    const page = (await get(`/blog/${post.slug}`)).body;
    expect(page).not.toBe(pageBefore); // the page cache moved on (updated_at)
    expect(page).toContain(`<img class="cover" src="${hero}"`);
    expect(page).toContain(`<meta property="og:image" content="${hero}">`);
    expect(page).toContain(`content="${hero}"`);
    expect(page).not.toContain(`/blog/cover/g/${bg}-`);
    expect((await get(`/blog/cover/g/${key}-1200x630.png`)).statusCode).toBe(200);
    // the platform view: the per-network choice (YouTube keeps the video's own thumbnail), the square image and no
    // pending work
    expect(done.coverImages?.find((i) => i.target === 'youtube')).toEqual({
      target: 'youtube',
      source: 'video',
      size: null,
      url: null,
    });
    expect(done.squareImageUrl).toBe(`/blog/cover/g/${key}-1080x1080.png`);
    expect(done.composedPending).toBe(false);
    // the public JSON names only the key
    const pub = JSON.stringify((await t.req('GET', '/api/blog/posts', { cookie: sa.cookie })).body);
    expect(pub).toContain(`"composed":{"assetKey":"${key}"}`);
    // link cards
    await q(`UPDATE social_shares SET status='pending' WHERE post_id=$1`, [post.id]);
    fake.calls = [];
    await socialTick(t.app.ctx);
    expect(fake.calls.find((c) => c.network === 'facebook')?.p.imageUrl).toBe(hero);

    // the same image again is no event
    await recordComposedCover(
      t.app.ctx,
      post.id,
      img,
      { backgroundKey: bg, title: post.title },
      {},
      await blogStreamVersion(t.app.ctx.pool, post.id),
    );
    expect(await composedEvents(post.id)).toHaveLength(1);

    const before = await postRows();
    await replayPost(post.id);
    expect(await postRows()).toEqual(before);

    const audit = await q(`SELECT summary FROM platform_audit_log WHERE action='BlogPostCoverComposed'`);
    expect(audit.map((a) => a.summary)).toContain(`Blog post image made: ${post.title}`);

    await clearComposedCover(t.app.ctx, post.id, 'removed', {});
    const after = (await get(`/blog/${post.slug}`)).body;
    expect(after).toContain(`<meta property="og:image" content="${O}/blog/cover/g/${bg}-1200x630.png">`);
  });

  it('refuses a stale title or background and wrong images', async () => {
    const { post, bg } = await publishWithBackground();
    const img = coverImages([1, 1, 1]);
    await expect(
      recordComposedCover(
        t.app.ctx,
        post.id,
        img,
        { backgroundKey: bg, title: 'An older title' },
        {},
        await blogStreamVersion(t.app.ctx.pool, post.id),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'stale_cover' });
    await expect(
      recordComposedCover(
        t.app.ctx,
        post.id,
        img,
        { backgroundKey: G, title: post.title },
        {},
        await blogStreamVersion(t.app.ctx.pool, post.id),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'stale_cover' });
    await expect(
      recordComposedCover(
        t.app.ctx,
        post.id,
        { ...img, '1280x720': solidPng(100, 100) },
        { backgroundKey: bg, title: post.title },
        {},
        await blogStreamVersion(t.app.ctx.pool, post.id),
      ),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_cover_image' });
    expect(await composedEvents(post.id)).toHaveLength(0);
  });

  it('a title change removes it in the same batch; other revisions keep it', async () => {
    const { post, bg } = await publishWithBackground();
    await recordComposedCover(
      t.app.ctx,
      post.id,
      coverImages([2, 2, 2]),
      { backgroundKey: bg, title: post.title },
      {},
      await blogStreamVersion(t.app.ctx.pool, post.id),
    );
    await revisePost(t.app.ctx, post.id, { summary: `${post.summary} More.` }, { userId: sa.id });
    expect((await getPostRow(t.app.ctx, 'id', post.id))?.cover_composed).not.toBeNull();
    await revisePost(t.app.ctx, post.id, { title: `${post.title} again` }, { userId: sa.id });
    const r = await getPostRow(t.app.ctx, 'id', post.id);
    expect(r?.cover_composed).toBeNull();
    const evs = await t.app.ctx.store.read(blogStream(post.id));
    const last = evs.slice(-2).map((e) => e.event.type);
    expect(last).toEqual(['BlogPostRevised', 'BlogPostCoverComposed']);
    expect(evs.at(-1)?.event.payload).toMatchObject({ composed: null, reason: 'title_changed' });
    expect(needsComposition(r as Record<string, unknown>)).toBe(true);
    const page = (await get(`/blog/${post.slug}`)).body;
    expect(page).toContain(`/blog/cover/g/${bg}-1200x630.png`);
  });

  it('a new background removes it; the same background with a new prompt keeps it', async () => {
    const { post, bg } = await publishWithBackground();
    await recordComposedCover(
      t.app.ctx,
      post.id,
      coverImages([5, 5, 5]),
      { backgroundKey: bg, title: post.title },
      {},
      await blogStreamVersion(t.app.ctx.pool, post.id),
    );
    await setGeneratedCover(
      t.app.ctx,
      post.id,
      { assetKey: bg, prompt: 'Another prompt', style: 'brand' },
      {},
    );
    expect((await getPostRow(t.app.ctx, 'id', post.id))?.cover_composed).not.toBeNull();
    const bg2 = await storeCoverAsset(t.app.ctx, coverImages([250, 1, 1]));
    await setGeneratedCover(t.app.ctx, post.id, { assetKey: bg2, prompt: 'New', style: 'brand' }, {});
    expect((await getPostRow(t.app.ctx, 'id', post.id))?.cover_composed).toBeNull();
    expect((await composedEvents(post.id)).at(-1)?.event.payload).toMatchObject({
      composed: null,
      reason: 'background_changed',
    });
  });
});

describe('composing (the video worker step)', () => {
  it('a stock-only post is never composed', async () => {
    // make sure no other post is waiting
    for (;;) if (!(await composeNext(t.app.ctx, { compose: fakeCompose([]) }))) break;
    const { post } = await submitPost(t.app.ctx, blogContent(slug()), { userId: sa.id }, 'draft');
    const seen: Parameters<typeof fakeCompose>[0] = [];
    expect(await composeNext(t.app.ctx, { compose: fakeCompose(seen) })).toBe(false);
    expect(seen).toHaveLength(0);
    expect(await composedEvents(post.id)).toHaveLength(0);
    expect((await getPost(t.app.ctx, 'id', post.id)).composedPending).toBe(false);
  });

  it('a post that has only a picture brief (no picture yet) is never composed', async () => {
    for (;;) if (!(await composeNext(t.app.ctx, { compose: fakeCompose([]) }))) break;
    const { post } = await submitPost(t.app.ctx, blogContent(slug('brief')), { userId: sa.id }, 'draft', {
      artDirection: { subject: 'A lighthouse above a calm sea', mood: 'calm' },
    });
    const r = await getPostRow(t.app.ctx, 'id', post.id);
    const content = r?.content as
      | { coverImage: { generated?: { assetKey?: string; brief?: unknown } } }
      | undefined;
    const g = content?.coverImage.generated;
    expect(g?.brief).toBeTruthy();
    expect(g?.assetKey).toBeUndefined();
    expect(needsComposition(r as Record<string, unknown>)).toBe(false);
    const sqlIds = new Set((await q(COMPOSE_CANDIDATES_SQL)).map((x) => x.id));
    expect(sqlIds.has(post.id)).toBe(false);
    const seen: Parameters<typeof fakeCompose>[0] = [];
    expect(await composeNext(t.app.ctx, { compose: fakeCompose(seen) })).toBe(false);
    expect(seen).toHaveLength(0);
    expect(await composedEvents(post.id)).toHaveLength(0);
    expect((await getPost(t.app.ctx, 'id', post.id)).composedPending).toBe(false);
  });

  it('composes a post with a background, with its full title, and composes again after a title change', async () => {
    const { post, bg } = await publishWithBackground();
    expect(post.composedPending).toBe(true);
    const seen: Parameters<typeof fakeCompose>[0] = [];
    let dir = '';
    const compose: ComposeFn = async (input, outDir) => {
      dir = outDir;
      return fakeCompose(seen)(input, outDir);
    };
    for (let i = 0; i < 20 && !(await getPostRow(t.app.ctx, 'id', post.id))?.cover_composed; i++)
      await composeNext(t.app.ctx, { compose });
    const s = seen.at(-1);
    expect(s?.headline).toBe(post.title);
    expect(s?.kicker).toBe('New article');
    const stored = await q(`SELECT data FROM blog_cover_assets WHERE asset_key=$1 AND size='1280x720'`, [bg]);
    expect(s?.bg?.equals(stored[0]?.data)).toBe(true);
    expect(existsSync(dir)).toBe(false); // temp dir removed
    const r = await getPostRow(t.app.ctx, 'id', post.id);
    expect(r?.cover_composed).toMatchObject({ backgroundKey: bg, title: post.title });
    expect(needsComposition(r as Record<string, unknown>)).toBe(false);

    await revisePost(t.app.ctx, post.id, { title: `${post.title} v2` }, { userId: sa.id });
    for (let i = 0; i < 20 && !(await getPostRow(t.app.ctx, 'id', post.id))?.cover_composed; i++)
      await composeNext(t.app.ctx, { compose });
    expect((await getPostRow(t.app.ctx, 'id', post.id))?.cover_composed).toMatchObject({
      title: `${post.title} v2`,
    });
  });

  it('a failing composition backs off and removes its temp dir', async () => {
    for (;;) if (!(await composeNext(t.app.ctx, { compose: fakeCompose([]) }))) break;
    const { post } = await publishWithBackground();
    let calls = 0;
    let dir = '';
    const failing: ComposeFn = async (_i, outDir) => {
      calls++;
      dir = outDir;
      throw new Error('no browser');
    };
    for (let i = 0; i < 6; i++) await composeNext(t.app.ctx, { compose: failing });
    expect(calls).toBe(3); // three tries, then it waits
    expect(existsSync(dir)).toBe(false);
    expect(await composedEvents(post.id)).toHaveLength(0);
    t.clock.advance(3_600_001);
    await composeNext(t.app.ctx, { compose: failing });
    expect(calls).toBe(4);
  });

  it('the candidate query and needsComposition agree', async () => {
    const all = await q('SELECT * FROM blog_posts');
    const sqlIds = new Set((await q(COMPOSE_CANDIDATES_SQL)).map((r) => r.id));
    expect(all.length).toBeGreaterThan(3);
    for (const r of all) expect(sqlIds.has(r.id)).toBe(needsComposition(r));
  });

  it('videoTick composes in the render role, also without a channel, and not in the publish role', async () => {
    for (;;) if (!(await composeNext(t.app.ctx, { compose: fakeCompose([]) }))) break;
    await publishWithBackground();
    const seen: Parameters<typeof fakeCompose>[0] = [];
    await videoTick(t.app.ctx, { role: 'publish', compose: fakeCompose(seen) });
    expect(seen).toHaveLength(0);
    await videoTick(t.app.ctx, { role: 'render', compose: fakeCompose(seen) });
    expect(seen).toHaveLength(1);
  });
});

describe('stale composed covers (version guard, clear on revise, never served)', () => {
  let shade = 40;
  const compose = async (postId: string, bg: string, title: string) =>
    recordComposedCover(
      t.app.ctx,
      postId,
      coverImages([++shade, 41, 42]),
      { backgroundKey: bg, title },
      {},
      await blogStreamVersion(t.app.ctx.pool, postId),
    );

  it('an API revision that changes the generated cover clears it in the same batch; a summary edit keeps it', async () => {
    const { post, bg } = await publishWithBackground();
    await compose(post.id, bg, post.title);
    await revisePost(t.app.ctx, post.id, { summary: `${post.summary} Extra.` }, { userId: sa.id });
    expect((await getPostRow(t.app.ctx, 'id', post.id))?.cover_composed).not.toBeNull();
    const bg2 = await storeCoverAsset(t.app.ctx, coverImages([200, 3, 3]));
    const base = (await getPostRow(t.app.ctx, 'id', post.id))?.content.coverImage;
    await revisePost(
      t.app.ctx,
      post.id,
      { coverImage: { ...base, generated: { assetKey: bg2, prompt: 'Other', style: 'brand' } } },
      { userId: sa.id },
    );
    expect((await getPostRow(t.app.ctx, 'id', post.id))?.cover_composed).toBeNull();
    const evs = await t.app.ctx.store.read(blogStream(post.id));
    expect(evs.slice(-2).map((e) => e.event.type)).toEqual(['BlogPostRevised', 'BlogPostCoverComposed']);
    expect(evs.at(-1)?.event.payload).toMatchObject({ composed: null, reason: 'background_changed' });
  });

  it('refuses an older version: nothing recorded, no pictures stored', async () => {
    const { post, bg } = await publishWithBackground();
    const old = await blogStreamVersion(t.app.ctx.pool, post.id);
    await revisePost(t.app.ctx, post.id, { summary: `${post.summary} Newer.` }, { userId: sa.id });
    const before = (await q('SELECT count(*)::int AS n FROM blog_cover_assets'))[0]?.n;
    await expect(
      recordComposedCover(
        t.app.ctx,
        post.id,
        coverImages([77, 78, 79]),
        { backgroundKey: bg, title: post.title },
        {},
        old,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'stale_cover' });
    expect(await composedEvents(post.id)).toHaveLength(0);
    expect((await q('SELECT count(*)::int AS n FROM blog_cover_assets'))[0]?.n).toBe(before);
    await compose(post.id, bg, post.title);
    expect(await composedEvents(post.id)).toHaveLength(1);
  });

  it('composeNext: a post revised while composing is not failed and is composed again next call', async () => {
    for (;;) if (!(await composeNext(t.app.ctx, { compose: fakeCompose([]) }))) break;
    const { post } = await publishWithBackground();
    let first = true;
    const racing: ComposeFn = async (input, outDir) => {
      if (first) {
        first = false;
        await revisePost(t.app.ctx, post.id, { summary: `${post.summary} Racing.` }, { userId: sa.id });
      }
      return fakeCompose([])(input, outDir);
    };
    expect(await composeNext(t.app.ctx, { compose: racing })).toBe(true);
    expect(await composedEvents(post.id)).toHaveLength(0);
    expect(await composeNext(t.app.ctx, { compose: racing })).toBe(true);
    expect(await composedEvents(post.id)).toHaveLength(1);
  });

  it('a composed cover for another title or background is ignored by every reader', async () => {
    t.app.ctx.social = fake;
    const { post, bg } = await publishWithBackground();
    const done = await compose(post.id, bg, post.title);
    const key = done.composedCover?.assetKey as string;
    // matching: used
    expect(coverRefOf((await getPostRow(t.app.ctx, 'id', post.id)) as never).composed?.assetKey).toBe(key);
    expect(await isCurrentComposedKey(t.app.ctx, key)).toBe(true);
    expect((await get(`/blog/${post.slug}`)).body).toContain(`/blog/cover/g/${key}-1200x630.png`);
    // stale (changed behind the API, as an old row would be)
    await q(
      `UPDATE blog_posts SET cover_composed = jsonb_set(cover_composed, '{title}', '"Old headline"'), updated_at = updated_at + interval '1 minute' WHERE id=$1`,
      [post.id],
    );
    const r = (await getPostRow(t.app.ctx, 'id', post.id)) as Record<string, any>;
    expect(coverRefOf(r as never).composed).toBeUndefined();
    expect((await getPost(t.app.ctx, 'id', post.id)).composedCover).toBeNull();
    expect(await isCurrentComposedKey(t.app.ctx, key)).toBe(false);
    const page = (await get(`/blog/${post.slug}`)).body;
    expect(page).not.toContain(key);
    expect(page).toContain(`<meta property="og:image" content="${O}/blog/cover/g/${bg}-1200x630.png">`);
    expect(
      await instagramCoverKey(t.app.ctx, { kind: 'article', format: 'short', ref: post.slug }),
    ).toBeNull();
    // a stale background is ignored too
    await q(
      `UPDATE blog_posts SET cover_composed = jsonb_set(cover_composed, '{title}', to_jsonb(title::text)) WHERE id=$1`,
      [post.id],
    );
    expect(coverRefOf((await getPostRow(t.app.ctx, 'id', post.id)) as never).composed?.assetKey).toBe(key);
    await q(
      `UPDATE blog_posts SET cover_composed = jsonb_set(cover_composed, '{backgroundKey}', '"${G}"') WHERE id=$1`,
      [post.id],
    );
    expect(coverRefOf((await getPostRow(t.app.ctx, 'id', post.id)) as never).composed).toBeUndefined();
  });
});
