import type { BlogContent } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blogStream, publishPost, submitPost } from '../src/commands/blog.ts';
import { readCoverAsset, setGeneratedCover, storeCoverAsset } from '../src/commands/blog-cover.ts';
import { socialTick } from '../src/commands/social.ts';
import { withTx } from '../src/db/tx.ts';
import { blogProjectors } from '../src/projections/blog.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { bearer, blogContent, FakeSocial, makeKey } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { coverImages, solidPng } from './helpers/png.ts';
import { ok } from './helpers/world.ts';

let t: TestApp;
let sa: { id: string; email: string; cookie: string };
const fake = new FakeSocial();
let n = 0;
const slug = (p = 'cover') => `${p}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
const get = (url: string) => t.app.inject({ method: 'GET', url });
const api = (secret: string, method: string, url: string, body?: unknown) =>
  t.req(method, url, { headers: bearer(secret), ...(body !== undefined ? { body } : {}) });
const postRows = () =>
  q(
    `SELECT id, slug, content, title, status, content_hash, updated_at, published_at FROM blog_posts ORDER BY id`,
  );

/** Rebuilds one post's row from its own event stream with the blog projectors (a targeted replay). */
async function replayPost(postId: string) {
  const events = await t.app.ctx.store.read(blogStream(postId));
  await withTx(t.app.ctx.pool, async (tx) => {
    await tx.query('DELETE FROM blog_posts WHERE id=$1', [postId]);
    for (const e of events) await blogProjectors[e.event.type]?.(tx, e);
  });
}

async function publish(over: Partial<BlogContent> = {}) {
  const { post } = await submitPost(t.app.ctx, blogContent(slug(), over), { userId: sa.id }, 'draft');
  await publishPost(t.app.ctx, post.id, { userId: sa.id });
  return post;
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

describe('cover asset store', () => {
  it('stores three sizes under a content-hash key, idempotently, and refuses bad images', async () => {
    const imgs = coverImages([10, 20, 30]);
    const key = await storeCoverAsset(t.app.ctx, imgs, { userId: sa.id });
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await storeCoverAsset(t.app.ctx, coverImages([10, 20, 30]))).toBe(key);
    const rs = await q('SELECT size, bytes FROM blog_cover_assets WHERE asset_key=$1 ORDER BY size', [key]);
    expect(rs.map((r) => r.size)).toEqual(['1080x1080', '1200x630', '1280x720']);
    expect((await readCoverAsset(t.app.ctx, key, '1080x1080'))?.equals(imgs['1080x1080'])).toBe(true);

    const bad = [
      { ...imgs, '1200x630': solidPng(1200, 600) },
      { ...imgs, '1080x1080': Buffer.alloc(0) },
      { ...imgs, '1280x720': Buffer.from('not a png at all, just some text here') },
      { ...imgs, '1280x720': undefined as unknown as Buffer },
    ];
    for (const b of bad)
      await expect(storeCoverAsset(t.app.ctx, b)).rejects.toMatchObject({
        status: 400,
        code: 'invalid_cover_image',
      });
  });
});

describe('GET /blog/cover/g/*', () => {
  let key: string;
  beforeAll(async () => {
    key = await storeCoverAsset(t.app.ctx, coverImages([200, 10, 10]));
  });

  it('serves a stored size as an immutable PNG', async () => {
    for (const size of ['1200x630', '1080x1080', '1280x720']) {
      const r = await get(`/blog/cover/g/${key}-${size}.png`);
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toBe('image/png');
      expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      expect(r.rawPayload.subarray(1, 4).toString('latin1')).toBe('PNG');
    }
  });

  it.each([
    () => `/blog/cover/g/${'0'.repeat(64)}-1200x630.png`,
    (k: string) => `/blog/cover/g/${k}-999x999.png`,
    (k: string) => `/blog/cover/g/${k}-1200x630.jpg`,
    (k: string) => `/blog/cover/g/${k.toUpperCase()}-1200x630.png`,
    (k: string) => `/blog/cover/g/${k}.png`,
    () => '/blog/cover/g/',
    () => '/blog/cover/g/a/../x',
    () => '/blog/cover/g/..%2f..%2fetc%2fpasswd',
    () => '/blog/cover/g/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    () => '/blog/cover/g/%2e%2e/%2e%2e/package.json',
    () => '/blog/cover/g//etc/passwd',
    () => '/blog/cover/g/%2Fetc%2Fpasswd',
    (k: string) => `/blog/cover/g/a/${k}-1200x630.png`,
    (k: string) => `/blog/cover/g/${k}-1200x630.png%00.png`,
    (k: string) => `/blog/cover/g/${k}-1200x630.png%2f..`,
  ])('answers 404 for %s', async (url) => {
    const r = await get(url(key));
    expect(r.statusCode).toBe(404);
    expect(r.headers['content-type'] ?? '').not.toContain('image/png');
  });
});

describe('GET /blog/cover/g/ traversal out of the prefix', () => {
  it('a literal ../ leaves the prefix and never answers an image', async () => {
    for (const url of [
      '/blog/cover/g/../x',
      '/blog/cover/g/../../package.json',
      '/blog/cover/g/../../../etc/passwd',
    ]) {
      const r = await get(url);
      expect([400, 404]).toContain(r.statusCode);
      expect(r.headers['content-type'] ?? '').not.toContain('image/png');
    }
  });
});

describe('choosing and clearing a generated cover', () => {
  it('every place shows it, clearing falls back to the stock cover, and a replay reproduces both', async () => {
    await t.req('PUT', '/api/platform/social/channels/facebook', {
      cookie: sa.cookie,
      body: {
        accountId: '12345',
        accountName: 'Guildwise HQ',
        accessToken: 'EAAB-token-for-cover-test-1234',
      },
    });
    const key = await storeCoverAsset(t.app.ctx, coverImages([1, 200, 1]));
    const post = await publish();
    const stock = 'http://aom.test/blog/cover/ai-agents.png';
    const gen = `http://aom.test/blog/cover/g/${key}-1200x630.png`;
    const pages = async () => {
      const list = (await get('/blog')).body;
      const article = (await get(`/blog/${post.slug}`)).body;
      const rss = (await get('/blog/rss.xml')).body;
      return { list, article, rss };
    };
    const before = await pages();
    expect(before.article).toContain(`<meta property="og:image" content="${stock}">`);

    const chosen = await setGeneratedCover(
      t.app.ctx,
      post.id,
      { assetKey: key, prompt: 'A calm office', style: 'brand' },
      { userId: sa.id },
    );
    expect(chosen.coverImage.generated?.assetKey).toBe(key);
    const withGen = await pages();
    expect(withGen.list).toContain(`<img src="${gen}"`);
    expect(withGen.article).toContain(`<img class="cover" src="${gen}"`);
    expect(withGen.article).toContain(`<meta property="og:image" content="${gen}">`);
    expect(withGen.rss).toContain(`<enclosure url="${gen}"`);
    expect(withGen.rss).toContain(`<img src="${gen}"`);
    // the public JSON carries it too
    const pub = await ok(t.req('GET', '/api/blog/posts', { cookie: sa.cookie }));
    expect(JSON.stringify(pub)).toContain(key);
    // the social share uses the card size
    await q(`UPDATE social_shares SET status='pending' WHERE post_id=$1`, [post.id]);
    fake.calls = [];
    await socialTick(t.app.ctx);
    expect(fake.calls.find((c) => c.network === 'facebook')?.p.imageUrl).toBe(gen);

    const rowsChosen = await postRows();
    await replayPost(post.id);
    expect(await postRows()).toEqual(rowsChosen);

    // the same choice again is no event
    const count = async () =>
      (await q(`SELECT count(*)::int AS n FROM events WHERE type='BlogPostCoverChosen'`))[0]?.n;
    const c1 = await count();
    await setGeneratedCover(t.app.ctx, post.id, chosen.coverImage.generated!, { userId: sa.id });
    expect(await count()).toBe(c1);

    await setGeneratedCover(t.app.ctx, post.id, null, { userId: sa.id });
    const cleared = await pages();
    expect(cleared.list).not.toContain('/blog/cover/g/');
    expect(cleared.rss).not.toContain('/blog/cover/g/');
    expect(cleared.article).toContain(`<meta property="og:image" content="${stock}">`);
    const content = (await q('SELECT content FROM blog_posts WHERE id=$1', [post.id]))[0]?.content;
    expect('generated' in content.coverImage).toBe(false);

    const rowsCleared = await postRows();
    await replayPost(post.id);
    expect(await postRows()).toEqual(rowsCleared);

    const audit = await q(
      `SELECT summary FROM platform_audit_log WHERE action='BlogPostCoverChosen' ORDER BY at`,
    );
    expect(audit.map((a) => a.summary.split(':')[0])).toEqual(
      expect.arrayContaining(['Blog post cover chosen', 'Blog post cover cleared']),
    );
  });

  it('refuses an unknown key or an invalid object', async () => {
    const post = await publish();
    await expect(
      setGeneratedCover(
        t.app.ctx,
        post.id,
        { assetKey: '9'.repeat(64), prompt: 'p', style: 's' },
        { userId: sa.id },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'validation_error' });
    await expect(
      setGeneratedCover(t.app.ctx, post.id, { assetKey: 'x', prompt: 'p', style: 's' }, { userId: sa.id }),
    ).rejects.toMatchObject({ status: 400, code: 'validation_error' });
  });
});

describe('the Blog API', () => {
  it('works as before without generated, round-trips it with a stored key, and keeps it over a PATCH', async () => {
    const k = await makeKey(t, sa.cookie, ['blog:write', 'blog:read']);
    const plain = blogContent(slug('api'));
    const a = await api(k.secret, 'POST', '/api/v1/blog/posts', plain);
    expect(a.status).toBe(201);
    expect(a.body.coverImage).toEqual(plain.coverImage);

    const key = await storeCoverAsset(t.app.ctx, coverImages([5, 5, 250]));
    const other = await storeCoverAsset(t.app.ctx, coverImages([5, 250, 5]));
    const generated = { assetKey: key, prompt: 'A calm office', style: 'brand', candidates: [other] };
    const c = blogContent(slug('api'));
    const b = await api(k.secret, 'POST', '/api/v1/blog/posts', {
      ...c,
      coverImage: { ...c.coverImage, generated },
    });
    expect(b.status).toBe(201);
    expect(b.body.coverImage.generated).toEqual(generated);
    const got = await api(k.secret, 'GET', `/api/v1/blog/posts/${c.slug}`);
    expect(got.body.coverImage.generated).toEqual(generated);

    // a PATCH of the stock cover only keeps the generated one
    const p = await api(k.secret, 'PATCH', `/api/v1/blog/posts/${c.slug}`, {
      coverImage: { defaultKey: 'how-to', alt: 'Another alt text' },
    });
    expect(p.status).toBe(200);
    expect(p.body.coverImage).toEqual({ defaultKey: 'how-to', alt: 'Another alt text', generated });
  });

  it('rejects an invalid or unknown generated cover with the field path', async () => {
    const k = await makeKey(t, sa.cookie, ['blog:write']);
    const c = blogContent(slug('api'));
    const send = (generated: unknown) =>
      api(k.secret, 'POST', '/api/v1/blog/posts', { ...c, coverImage: { ...c.coverImage, generated } });
    const missing = await send({ prompt: 'p', style: 's' });
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.body)).toContain('assetKey');
    expect((await send({ assetKey: 'ABC', prompt: 'p', style: 's' })).status).toBe(400);
    const dup = 'e'.repeat(64);
    expect((await send({ assetKey: dup, prompt: 'p', style: 's', candidates: [dup, dup] })).status).toBe(400);
    const unknown = await send({ assetKey: 'f'.repeat(64), prompt: 'p', style: 's' });
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(unknown.body)).toContain('coverImage.generated.assetKey');
    expect((await q('SELECT 1 FROM blog_posts WHERE slug=$1', [c.slug])).length).toBe(0);
  });
});

describe('hand-written articles', () => {
  it('a save from the editor keeps the generated cover', async () => {
    const created = await ok(
      t.req('POST', '/api/platform/blog/manual', {
        cookie: sa.cookie,
        body: {
          title: 'A manual cover post',
          summary: 'A short summary of the article.',
          bodyMarkdown: 'Hi',
          tags: [],
        },
      }),
      201,
    );
    const id = created.id;
    const key = await storeCoverAsset(t.app.ctx, coverImages([9, 9, 9]));
    await setGeneratedCover(t.app.ctx, id, { assetKey: key, prompt: 'p', style: 's' }, { userId: sa.id });
    const saved = await ok(
      t.req('PUT', `/api/platform/blog/manual/${id}`, {
        cookie: sa.cookie,
        body: {
          title: 'A manual cover post, edited',
          summary: 'A short summary of the article.',
          bodyMarkdown: 'Hi again',
          tags: [],
          coverImage: { defaultKey: 'how-to', alt: 'A new alt text' },
        },
      }),
    );
    expect(saved.coverImage).toEqual({
      defaultKey: 'how-to',
      alt: 'A new alt text',
      generated: { assetKey: key, prompt: 'p', style: 's' },
    });
  });
});
