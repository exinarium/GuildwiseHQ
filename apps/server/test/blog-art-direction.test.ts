import type { BlogContent } from '@aom/shared';
import { artDirectionPrompt } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blogStream, getPost, publishPost, revisePost, submitPost } from '../src/commands/blog.ts';
import {
  coverBriefEntry,
  coverFromInput,
  sameGeneratedCover,
  setGeneratedCover,
  storeCoverAsset,
} from '../src/commands/blog-cover.ts';
import { withTx } from '../src/db/tx.ts';
import { blogProjectors } from '../src/projections/blog.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { bearer, blogContent, makeKey } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { coverImages } from './helpers/png.ts';

let t: TestApp;
let sa: { id: string; email: string; cookie: string };
let n = 0;
const slug = () => `art-${++n}-${Math.random().toString(36).slice(2, 6)}`;
const get = (url: string) => t.app.inject({ method: 'GET', url });
const brief = {
  subject: 'A lighthouse above a calm sea',
  visualMetaphor: 'A steady beam guiding small boats',
  mood: 'calm',
  compositionNotes: 'Wide shot, horizon on the lower third',
};
const prompt = artDirectionPrompt(brief);
const writer = { system: 'blog-writer' as const };
const events = async (id: string) => (await t.app.ctx.store.read(blogStream(id))).map((e) => e.event.type);
const contentOf = async (id: string) =>
  (await q('SELECT content FROM blog_posts WHERE id=$1', [id]))[0]?.content as BlogContent;

async function replayPost(postId: string) {
  const evs = await t.app.ctx.store.read(blogStream(postId));
  await withTx(t.app.ctx.pool, async (tx) => {
    await tx.query('DELETE FROM blog_posts WHERE id=$1', [postId]);
    for (const e of evs) await blogProjectors[e.event.type]?.(tx, e);
  });
}

beforeAll(async () => {
  t = await createTestApp();
  sa = await t.superAdminSession();
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

describe('submitPost with a brief', () => {
  it('stores it as coverImage.generated.prompt (and brief) in the same batch, and reads it back', async () => {
    const r = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', { artDirection: brief });
    expect(r.created).toBe(true);
    expect(r.artDirectionDropped).toBeUndefined();
    expect(r.post.coverImage.generated).toEqual({ prompt, style: 'brand', brief });
    expect(r.post.warnings).toEqual([]);
    expect(await events(r.post.id)).toEqual(['BlogPostSubmitted', 'BlogPostCoverChosen']);
    const read = await getPost(t.app.ctx, 'id', r.post.id);
    expect(read.coverImage.generated?.prompt).toBe(prompt);
    expect(read.coverImage.generated?.brief).toEqual(brief);
    expect(read.coverImage.defaultKey).toBe('ai-agents');
  });

  it('the picture job of a post with a brief is made from the brief; a dropped brief gives a derived one', async () => {
    const jobOf = async (id: string) =>
      (await q(`SELECT brief FROM image_jobs WHERE subject_kind='blog_post' AND subject_id=$1`, [id])).map(
        (j) => j.brief as { prompt: string; source: string },
      );
    const ok = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', { artDirection: brief });
    const jobs = await jobOf(ok.post.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ source: 'post_prompt', prompt });
    const bad = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', {
      artDirection: { ...brief, subject: 'A woman at a desk' },
    });
    expect(bad.artDirectionDropped).toBeTruthy();
    const derived = await jobOf(bad.post.id);
    expect(derived).toHaveLength(1);
    expect(derived[0]?.source).toBe('derived');
    expect(derived[0]?.prompt).not.toContain('woman');
  });

  it('strips a palette and other keys, and cleans spacing', async () => {
    const r = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', {
      artDirection: {
        ...brief,
        subject: '  A lighthouse   above a calm sea ',
        palette: ['#f00'],
        style: 'x',
      },
    });
    expect(r.post.coverImage.generated?.brief).toEqual(brief);
    expect(JSON.stringify(await contentOf(r.post.id))).not.toContain('#f00');
  });

  it('a post without a brief is stored as before: no cover event, no generated key', async () => {
    const r = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review');
    expect(await events(r.post.id)).toEqual(['BlogPostSubmitted']);
    expect('generated' in (await contentOf(r.post.id)).coverImage).toBe(false);
    expect(r.artDirectionDropped).toBeUndefined();
    const again = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', {
      artDirection: undefined,
    });
    expect(await events(again.post.id)).toEqual(['BlogPostSubmitted']);
  });

  it.each([
    ['text', { ...brief, mood: 'a bold headline across the top' }, /text/],
    ['a logo', { ...brief, subject: 'The company logo on a sail' }, /logo/],
    ['a person', { ...brief, compositionNotes: 'A real person at a desk' }, /person/],
    ['markup', { ...brief, subject: '<img src=x onerror=alert(1)>' }, /not valid/],
    ['a link', { ...brief, mood: 'see https://example.com' }, /not valid/],
    ['a long field', { ...brief, mood: 'x'.repeat(500) }, /not valid/],
    ['junk', 'not an object', /not valid/],
  ])('drops a brief that asks for %s, accepts the post, and adds no warning', async (_n, bad, why) => {
    const warn: unknown[][] = [];
    const log = t.app.ctx.log;
    const orig = log.warn.bind(log);
    log.warn = ((...a: unknown[]) => {
      warn.push(a);
      return (orig as (...x: unknown[]) => void)(...a);
    }) as typeof log.warn;
    try {
      const r = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', { artDirection: bad });
      expect(r.created).toBe(true);
      expect(r.artDirectionDropped?.[0]).toMatch(why);
      expect(r.post.warnings).toEqual([]);
      expect(r.post.coverImage).toEqual({ defaultKey: 'ai-agents', alt: 'Abstract agents at work' });
      expect(await events(r.post.id)).toEqual(['BlogPostSubmitted']);
      // the log carries the reasons, never the brief's text
      const logged = JSON.stringify(warn);
      expect(logged).toContain('art direction dropped');
      expect(logged).not.toContain('onerror');
      expect(logged).not.toContain('example.com');
    } finally {
      log.warn = orig as typeof log.warn;
    }
  });

  it('a retry of the same post appends no cover event and keeps the first answer', async () => {
    const content = blogContent(slug());
    const first = await submitPost(t.app.ctx, content, writer, 'in_review', { artDirection: brief });
    const retry = await submitPost(t.app.ctx, content, writer, 'in_review', {
      artDirection: { ...brief, subject: 'Something else entirely' },
    });
    expect(retry.created).toBe(false);
    expect(retry.post.id).toBe(first.post.id);
    expect(await events(first.post.id)).toEqual(['BlogPostSubmitted', 'BlogPostCoverChosen']);
    expect(retry.post.coverImage.generated?.brief).toEqual(brief);
  });

  it('replays from its own events to the same row', async () => {
    const a = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', { artDirection: brief });
    const b = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review');
    const cols = 'id, slug, content, title, status, content_hash, updated_at, published_at, warnings';
    const rowsOf = () =>
      q(`SELECT ${cols} FROM blog_posts WHERE id = ANY($1::uuid[]) ORDER BY id`, [[a.post.id, b.post.id]]);
    const before = await rowsOf();
    await replayPost(a.post.id);
    await replayPost(b.post.id);
    expect(await rowsOf()).toEqual(before);
  });
});

describe('the brief survives the rest of the post life', () => {
  it('an edit of the alt text keeps it', async () => {
    const r = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', { artDirection: brief });
    const revised = await revisePost(
      t.app.ctx,
      r.post.id,
      { coverImage: { defaultKey: 'automation', alt: 'A different alt text' } },
      { userId: sa.id },
    );
    expect(revised.coverImage).toMatchObject({
      defaultKey: 'automation',
      alt: 'A different alt text',
      generated: { prompt, brief },
    });
  });

  it('a patch that names a cover without a picture is refused, and one with a picture keeps the brief', async () => {
    const r = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', { artDirection: brief });
    const cover = { defaultKey: 'ai-agents' as const, alt: 'Abstract agents at work' };
    await expect(
      revisePost(
        t.app.ctx,
        r.post.id,
        { coverImage: { ...cover, generated: { prompt: 'p', style: 's' } as never } },
        { userId: sa.id },
      ),
    ).rejects.toMatchObject({ status: 400 });
    const key = await storeCoverAsset(t.app.ctx, coverImages([4, 5, 6]));
    const revised = await revisePost(
      t.app.ctx,
      r.post.id,
      {
        coverImage: {
          ...cover,
          generated: {
            assetKey: key,
            prompt: 'A picture',
            style: 'brand',
            brief: { subject: 'Forged brief here' },
          } as never,
        },
      },
      { userId: sa.id },
    );
    expect(revised.coverImage.generated).toEqual({
      assetKey: key,
      prompt: 'A picture',
      style: 'brand',
      brief,
    });
  });

  it('the picture comes later: setGeneratedCover keeps the brief, and clearing removes the cover', async () => {
    const r = await submitPost(t.app.ctx, blogContent(slug()), writer, 'in_review', { artDirection: brief });
    const key = await storeCoverAsset(t.app.ctx, coverImages([7, 8, 9]));
    const set = await setGeneratedCover(
      t.app.ctx,
      r.post.id,
      { assetKey: key, prompt, style: 'brand' },
      writer,
    );
    expect(set.coverImage.generated).toEqual({ assetKey: key, prompt, style: 'brand', brief });
    // a cover that has no picture is not accepted as an input
    await expect(
      setGeneratedCover(t.app.ctx, r.post.id, { prompt: 'p', style: 's' }, writer),
    ).rejects.toMatchObject({ status: 400 });
    const cleared = await setGeneratedCover(t.app.ctx, r.post.id, null, writer);
    expect(cleared.coverImage.generated).toBeUndefined();
  });

  it('sameGeneratedCover tells two briefs apart, whatever the key order', () => {
    const a = { prompt: 'p', style: 's', brief };
    expect(sameGeneratedCover(a, { ...a, brief: { ...brief } })).toBe(true);
    expect(
      sameGeneratedCover(a, { prompt: 'p', style: 's', brief: { mood: brief.mood, subject: brief.subject } }),
    ).toBe(false);
    expect(sameGeneratedCover(a, { prompt: 'p', style: 's' })).toBe(false);
    expect(sameGeneratedCover(undefined, null)).toBe(true);
  });

  it('coverBriefEntry keeps an existing picture and its prompt', () => {
    const cur = { assetKey: 'ab'.repeat(32), prompt: 'Mine', style: 'brand' };
    const e = coverBriefEntry('0b6f2a52-5d3c-4a34-9a51-2d7f1f0e9a11', brief, writer, cur);
    expect(e.event.payload.generated).toEqual({ ...cur, brief });
    expect(coverFromInput({ ...blogContent('x-post') }).coverImage).not.toHaveProperty('generated');
  });
});

describe('a brief-only post looks exactly like one without a brief', () => {
  it('the public pages and JSON do not change, and no brief text reaches them', async () => {
    const plain = await submitPost(t.app.ctx, blogContent(slug()), { userId: sa.id }, 'draft');
    await publishPost(t.app.ctx, plain.post.id, { userId: sa.id });
    const publicJson = async () => JSON.stringify((await get('/api/blog/posts')).json());
    const pages = async () => ({
      article: (await get(`/blog/${plain.post.slug}`)).body,
      list: (await get('/blog')).body,
      json: await publicJson(),
      one: JSON.stringify((await get(`/api/blog/posts/${plain.post.slug}`)).json()),
    });
    const before = await pages();
    await t.app.ctx.store.append([coverBriefEntry(plain.post.id, brief, writer)]);
    expect((await getPost(t.app.ctx, 'id', plain.post.id)).coverImage.generated?.brief).toEqual(brief);
    const after = await pages();
    const norm = (s: string) => s.replace(/"updatedAt":"[^"]*"/g, '"updatedAt":""');
    expect(norm(after.json)).toBe(norm(before.json));
    expect(norm(after.one)).toBe(norm(before.one));
    expect(after.article).toContain('/blog/cover/ai-agents.png');
    expect(after.article).not.toContain('lighthouse');
    expect(after.list).not.toContain('lighthouse');
    expect(after.json).not.toContain('lighthouse');
    expect(after.json).not.toContain('"generated"');
    expect(after.article.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '')).toBe(
      before.article.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, ''),
    );
  });
});

describe('the writer API', () => {
  let secret: string;
  beforeAll(async () => {
    secret = (await makeKey(t, sa.cookie, ['blog:write', 'blog:read'])).secret;
  });
  const post = (body: unknown) =>
    t.req('POST', '/api/v1/blog/posts', { headers: bearer(secret), body: body as object });

  it('accepts an artDirection, stores it and returns it', async () => {
    const r = await post({ ...blogContent(slug()), artDirection: brief });
    expect(r.status).toBe(201);
    expect(r.body.coverImage.generated).toEqual({ prompt, style: 'brand', brief });
    expect(r.body.artDirectionDropped).toBeUndefined();
    const read = await t.req('GET', `/api/v1/blog/posts/${r.body.slug}`, { headers: bearer(secret) });
    expect(read.body.coverImage.generated.prompt).toBe(prompt);
  });

  it('a bad brief is dropped and reported, the post is still created (201)', async () => {
    const r = await post({ ...blogContent(slug()), artDirection: { ...brief, mood: 'with our logo' } });
    expect(r.status).toBe(201);
    expect(r.body.artDirectionDropped).toHaveLength(1);
    expect(r.body.coverImage).toEqual({ defaultKey: 'ai-agents', alt: 'Abstract agents at work' });
    expect(r.body.warnings).toEqual([]);
  });

  it('a negation does not reach past a connector into a new person phrase', async () => {
    // its own key: the writer key's post rate limit is shared by the other tests of this block
    const own = (await makeKey(t, sa.cookie, ['blog:write', 'blog:read'])).secret;
    const post = (body: unknown) =>
      t.req('POST', '/api/v1/blog/posts', { headers: bearer(own), body: body as object });
    for (const notes of ['no clutter and a woman at a desk', 'without shadows and two men']) {
      const r = await post({ ...blogContent(slug()), artDirection: { ...brief, compositionNotes: notes } });
      expect(r.status, notes).toBe(201);
      expect(r.body.artDirectionDropped?.join(' '), notes).toMatch(/person/);
      expect(r.body.coverImage, notes).toEqual({ defaultKey: 'ai-agents', alt: 'Abstract agents at work' });
    }
    for (const notes of ['no people', 'without a person', 'no logos and people', 'no shadows and people']) {
      const r = await post({ ...blogContent(slug()), artDirection: { ...brief, compositionNotes: notes } });
      expect(r.status, notes).toBe(201);
      expect(r.body.artDirectionDropped, notes).toBeUndefined();
      expect(r.body.coverImage.generated?.brief?.compositionNotes, notes).toBe(notes);
    }
  });

  it('without a brief the answer has no new field', async () => {
    const r = await post(blogContent(slug()));
    expect(r.status).toBe(201);
    expect(r.body).not.toHaveProperty('artDirectionDropped');
    expect(r.body.coverImage).toEqual({ defaultKey: 'ai-agents', alt: 'Abstract agents at work' });
  });

  it('a client cannot send a brief, or a cover without its picture', async () => {
    const base = blogContent(slug());
    const noPicture = await post({
      ...base,
      coverImage: { ...base.coverImage, generated: { prompt: 'p', style: 's', brief } },
    });
    expect(noPicture.status).toBe(400);
    const key = await storeCoverAsset(t.app.ctx, coverImages([11, 12, 13]));
    const forged = await post({
      ...blogContent(slug()),
      coverImage: {
        defaultKey: 'ai-agents',
        alt: 'Abstract agents at work',
        generated: { assetKey: key, prompt: 'A picture', style: 'brand', brief },
      },
    });
    expect(forged.status).toBe(201);
    expect(forged.body.coverImage.generated).toEqual({ assetKey: key, prompt: 'A picture', style: 'brand' });
  });

  it('PATCH refuses a cover without a picture', async () => {
    const r = await post(blogContent(slug()));
    const patch = await t.req('PATCH', `/api/v1/blog/posts/${r.body.slug}`, {
      headers: bearer(secret),
      body: {
        coverImage: {
          defaultKey: 'ai-agents',
          alt: 'Abstract agents at work',
          generated: { prompt: 'p', style: 's' },
        },
      },
    });
    expect(patch.status).toBe(400);
  });
});
