import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { type APIRequestContext, expect, request, test } from '@playwright/test';
import { q } from '../support/db.ts';
import { BASE_URL, DATABASE_URL, ROOT, SMTP_URL } from '../support/env.ts';
import { freshTotp } from '../support/totp.ts';

// The optional art-direction brief of a blog post (writer API) and of a video draft's thumbnail: stored when clean,
// dropped (post still accepted) when it asks for text, logos or people, never shown on public pages.
test.describe.configure({ mode: 'serial' });

const RUN = randomBytes(3).toString('hex');
const BRIEFER = {
  email: `briefer-${RUN}@e2e.test`,
  name: 'E2E Briefer',
  password: 'briefer-password-12345',
};

const PARA =
  'AI agents work best when each one has a narrow job, a clear definition of done and a person who can see what they are doing. ';
let n = 0;
const slug = () => `art-${RUN}-${++n}`;
function content(s: string) {
  return {
    slug: s,
    title: `How teams use agents well: ${s}`,
    summary:
      'A practical look at how small teams give AI agents narrow jobs, review their work and keep a person in charge of the result.',
    bodyMarkdown: `## Why it matters\n\n${PARA.repeat(12)}\n\n## What to do\n\n- Give each agent one job\n- Review the output\n\n${PARA.repeat(12)}\n\n[Docs](https://example.com/docs)`,
    coverImage: { defaultKey: 'ai-agents', alt: 'Abstract agents at work' },
    tags: ['ai-agents'],
    sources: [{ title: 'Docs', url: 'https://example.com/docs' }],
    seo: {},
    social: {
      facebookText: 'New on the blog',
      linkedinText: 'New on the blog: agents',
      xText: 'New on the blog: agents #AI',
      blueskyText: 'New on the blog: agents',
    },
    aiDisclosure: { model: 'test-model', agentName: 'Writer' },
  };
}
const STOCK = { defaultKey: 'ai-agents', alt: 'Abstract agents at work' };
const BRIEF = {
  subject: 'A lighthouse above a calm sea',
  visualMetaphor: 'A steady beam guiding small boats',
  mood: 'calm, hopeful',
  compositionNotes: 'Wide shot, horizon on the lower third',
};

let platform: APIRequestContext;

/** A writer key straight in the table (only its sha256 is stored); one per test keeps clear of the 8-posts-a-day cap. */
async function writerKey(): Promise<APIRequestContext> {
  const secret = `gwk_${randomBytes(32).toString('base64url')}`;
  await q(
    `INSERT INTO blog_api_keys (id, name, prefix, key_hash, scopes, ip_allow_list, created_at)
     VALUES ($1, $2, $3, $4, $5, '{}', now())`,
    [
      randomUUID(),
      `e2e art direction ${RUN}`,
      secret.slice(0, 8),
      createHash('sha256').update(secret).digest('hex'),
      ['blog:read', 'blog:write'],
    ],
  );
  return request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { authorization: `Bearer ${secret}` } });
}

async function submit(key: APIRequestContext, body: Record<string, unknown>) {
  const res = await key.post('/api/v1/blog/posts', { data: body });
  return { status: res.status(), body: await res.json() };
}

const eventTypes = async (postId: string) =>
  (
    await q<{ type: string }>('SELECT type FROM events WHERE stream_id = $1 ORDER BY seq', [`blog-${postId}`])
  ).map((r) => r.type);

test.beforeAll(async () => {
  // a platform administrator of this spec's own (the shared one is set up by the platform spec)
  execFileSync(
    'node',
    [
      join(ROOT, 'apps/server/dist/superadmin-create.mjs'),
      '--email',
      BRIEFER.email,
      '--name',
      BRIEFER.name,
      '--password',
      BRIEFER.password,
    ],
    {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL, AOM_PUBLIC_ORIGIN: BASE_URL, AOM_SMTP_URL: SMTP_URL },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  platform = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const login = await platform.post('/api/auth/login', {
    data: { email: BRIEFER.email, password: BRIEFER.password },
  });
  expect(login.ok(), await login.text()).toBeTruthy();
  const setup = await platform.post('/api/auth/2fa/setup', { data: { password: BRIEFER.password } });
  expect(setup.ok(), await setup.text()).toBeTruthy();
  const { secret } = (await setup.json()) as { secret: string };
  const enable = await platform.post('/api/auth/2fa/enable', { data: { code: await freshTotp(secret) } });
  expect(enable.ok(), await enable.text()).toBeTruthy();
});

test.afterAll(async () => {
  await q(`UPDATE blog_api_keys SET revoked_at = now() WHERE name = $1`, [`e2e art direction ${RUN}`]);
  await platform?.dispose();
});

test('a post with a clean brief stores it as coverImage.generated and every read returns it', async () => {
  const key = await writerKey();
  const s = slug();
  const r = await submit(key, { ...content(s), artDirection: { ...BRIEF, palette: ['#ff0000'] } });
  expect(r.status).toBe(201);
  expect(r.body.artDirectionDropped).toBeUndefined();
  expect(r.body.warnings).toEqual([]);
  const g = r.body.coverImage.generated;
  expect(g.brief).toEqual(BRIEF);
  expect(g.style).toBe('brand');
  expect(g.prompt).toContain('A lighthouse above a calm sea');
  expect(g.prompt).toContain('A steady beam guiding small boats');
  expect(g).not.toHaveProperty('assetKey');
  // the palette comes from the brand, never from the brief
  expect(JSON.stringify(r.body)).not.toContain('#ff0000');
  expect(r.body.coverImage.defaultKey).toBe('ai-agents');

  // the writer's own read and the platform read
  const again = await (await key.get(`/api/v1/blog/posts/${s}`)).json();
  expect(again.coverImage.generated).toEqual(g);
  const admin = await platform.get(`/api/platform/blog/posts/${r.body.id}`);
  expect(admin.ok()).toBeTruthy();
  expect((await admin.json()).coverImage.generated).toEqual(g);
  // stored in the same batch as the post, through the cover event
  expect(await eventTypes(r.body.id)).toEqual(['BlogPostSubmitted', 'BlogPostCoverChosen']);
  await key.dispose();
});

test('typical negative lists in a brief are stored, not dropped', async () => {
  const key = await writerKey();
  for (const notes of [
    'No text, logos or people',
    'no human figures or faces',
    'No text overlays or logos',
    'No text overlays, logos or people',
    'avoid text elements and logos',
    'Logo-free, no captions, no blurry faces',
  ]) {
    const r = await submit(key, {
      ...content(slug()),
      artDirection: { ...BRIEF, compositionNotes: notes },
    });
    expect(r.status, notes).toBe(201);
    expect(r.body.artDirectionDropped, notes).toBeUndefined();
    expect(r.body.coverImage.generated?.brief?.compositionNotes, notes).toBe(notes);
  }
  await key.dispose();
});

test('a brief asking for text, a logo or a person is dropped; the post is accepted without a warning', async () => {
  const cases: Array<[string, Record<string, string>, RegExp]> = [
    ['a person', { ...BRIEF, subject: 'a woman at a desk' }, /person/],
    ['a person after a negation', { ...BRIEF, compositionNotes: 'no text and a woman at a desk' }, /person/],
    ['a logo (upper case)', { ...BRIEF, subject: 'The COMPANY LOGO on a sail' }, /logo/],
    ['text', { ...BRIEF, mood: 'a bold headline across the top' }, /text/],
    ['a caption', { ...BRIEF, compositionNotes: 'Caption at the bottom' }, /text/],
    ['a celebrity', { ...BRIEF, subject: 'A famous CEO waving at a harbour' }, /person/],
    ['markup', { ...BRIEF, subject: '<img src=x onerror=alert(1)> harbour' }, /not valid/],
    ['an over-long field', { ...BRIEF, mood: 'x'.repeat(500) }, /not valid/],
  ];
  let key = await writerKey();
  for (const [i, [name, brief, why]] of cases.entries()) {
    if (i === 6) {
      await key.dispose();
      key = await writerKey();
    }
    const r = await submit(key, { ...content(slug()), artDirection: brief });
    expect(r.status, name).toBe(201);
    expect(r.body.artDirectionDropped?.length, name).toBeGreaterThan(0);
    expect(r.body.artDirectionDropped.join(' '), name).toMatch(why);
    expect(r.body.warnings, name).toEqual([]);
    expect(r.body.coverImage, name).toEqual(STOCK);
    expect(await eventTypes(r.body.id), name).toEqual(['BlogPostSubmitted']);
    const row = (await q<{ content: unknown }>('SELECT content FROM blog_posts WHERE id=$1', [r.body.id]))[0];
    expect(JSON.stringify(row?.content), name).not.toContain('generated');
  }
  await key.dispose();
});

test('a negation does not reach past a connector into a new person phrase', async () => {
  const key = await writerKey();
  for (const notes of ['no clutter and a woman at a desk', 'without shadows and two men']) {
    const r = await submit(key, { ...content(slug()), artDirection: { ...BRIEF, compositionNotes: notes } });
    expect(r.status, notes).toBe(201);
    expect(r.body.artDirectionDropped?.join(' '), notes).toMatch(/person/);
    expect(r.body.coverImage, notes).toEqual(STOCK);
  }
  for (const notes of [
    'no people',
    'without a person',
    'no logos and people',
    'no shadows and people',
    'without any people',
  ]) {
    const r = await submit(key, { ...content(slug()), artDirection: { ...BRIEF, compositionNotes: notes } });
    expect(r.status, notes).toBe(201);
    expect(r.body.artDirectionDropped, notes).toBeUndefined();
    expect(r.body.coverImage.generated?.brief?.compositionNotes, notes).toBe(notes);
  }
  await key.dispose();
});

test('a post without a brief is stored exactly as before', async () => {
  const key = await writerKey();
  const r = await submit(key, content(slug()));
  expect(r.status).toBe(201);
  expect(r.body).not.toHaveProperty('artDirectionDropped');
  expect(r.body.coverImage).toEqual(STOCK);
  expect(await eventTypes(r.body.id)).toEqual(['BlogPostSubmitted']);
  await key.dispose();
});

test('a client cannot write a brief itself or name a cover without its picture', async () => {
  const key = await writerKey();
  const s = slug();
  const r = await submit(key, {
    ...content(s),
    coverImage: { ...STOCK, generated: { prompt: 'p', style: 'brand', brief: BRIEF } },
  });
  expect(r.status).toBe(400);
  const made = await platform.post('/api/platform/blog/posts', {
    data: { ...content(slug()), coverImage: { ...STOCK, generated: { prompt: 'p', style: 'brand' } } },
  });
  expect(made.status()).toBe(400);
  // a stored brief survives an API patch that tries to replace it
  const ok = await submit(key, { ...content(s), artDirection: BRIEF });
  expect(ok.status).toBe(201);
  const patch = await key.patch(`/api/v1/blog/posts/${s}`, {
    data: { title: `Patched title ${s}`, coverImage: { ...STOCK } },
  });
  expect(patch.ok(), await patch.text()).toBeTruthy();
  expect((await patch.json()).coverImage.generated?.brief).toEqual(BRIEF);
  await key.dispose();
});

test('published, a post with a brief renders like one without: stock cover, no brief in the page or public JSON', async () => {
  const key = await writerKey();
  const withBrief = await submit(key, { ...content(slug()), artDirection: BRIEF });
  const without = await submit(key, content(slug()));
  for (const p of [withBrief, without]) {
    const res = await platform.post(`/api/platform/blog/posts/${p.body.id}/publish`);
    expect(res.ok(), await res.text()).toBeTruthy();
  }
  const page = async (s: string) => {
    const res = await request.newContext({ baseURL: BASE_URL });
    const r = await res.get(`/blog/${s}`);
    expect(r.status()).toBe(200);
    const html = await r.text();
    await res.dispose();
    return html;
  };
  const a = await page(withBrief.body.slug);
  const b = await page(without.body.slug);
  for (const text of [BRIEF.subject, BRIEF.visualMetaphor, BRIEF.compositionNotes, 'generated', 'brief'])
    expect(a).not.toContain(text);
  expect(a).toContain('/blog/cover/ai-agents.png');
  expect(a).not.toContain('/blog/cover/g/');
  // the same page once the slug (also in the title) and the times are taken out
  const norm = (html: string, s: string) =>
    html
      .replaceAll(s, 'SLUG')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)/g, 'TIME')
      .replace(/"etag":"[^"]*"/g, '');
  expect(norm(a, withBrief.body.slug)).toBe(norm(b, without.body.slug));

  // the public JSON of Help > Blog
  const pub = await (await platform.get(`/api/blog/posts/${withBrief.body.slug}`)).json();
  expect(pub.coverImage).toEqual(STOCK);
  expect(JSON.stringify(pub)).not.toContain(BRIEF.subject);
  await key.dispose();
});

test('the platform editor opens a post with a brief and a save keeps the brief', async ({ browser }) => {
  const key = await writerKey();
  const r = await submit(key, { ...content(slug()), artDirection: BRIEF });
  expect(r.status).toBe(201);
  const ctx = await browser.newContext({ storageState: await platform.storageState() });
  const page = await ctx.newPage();
  await page.goto(`/platform/blog/${r.body.id}`);
  await expect(page.getByTestId('blog-post-editor')).toBeVisible();
  const title = page.getByTestId('blog-title');
  await expect(title).toHaveValue(r.body.title);
  await title.fill(`Edited in the editor ${r.body.slug}`);
  await page.getByTestId('blog-save').click();
  await expect(page.getByText('Saved')).toBeVisible();
  const after = await (await platform.get(`/api/platform/blog/posts/${r.body.id}`)).json();
  expect(after.title).toBe(`Edited in the editor ${r.body.slug}`);
  expect(after.coverImage.generated?.brief).toEqual(BRIEF);
  await ctx.close();
  await key.dispose();
});

// ---- the picture job: a stored brief is its prompt, and the picture it brings keeps the brief

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
function crc32(buf: Buffer) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function pngChunk(type: string, data: Buffer) {
  const t = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc32(t));
  return Buffer.concat([len, t, c]);
}
/** A plain RGB PNG of w x h; `shade` makes each candidate a different picture. */
function png(w: number, h: number, shade: number) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) {
    row[1 + x * 3] = shade;
    row[2 + x * 3] = (x * 255) / w;
    row[3 + x * 3] = 180;
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const SIZES = ['1200x630', '1080x1080', '1280x720'] as const;

type Job = { id: string; brief: { prompt: string; source: string; style: string } };
const jobOf = async (postId: string) =>
  (
    await q<Job>(
      `SELECT id, brief FROM image_jobs WHERE subject_kind='blog_post' AND subject_id=$1 ORDER BY created_at`,
      [postId],
    )
  )[0];

test('the picture job of a post with a brief uses the brief; the picture it brings keeps the brief', async () => {
  const key = await writerKey();
  const r = await submit(key, { ...content(slug()), artDirection: BRIEF });
  expect(r.status).toBe(201);
  const g = r.body.coverImage.generated;

  // queued with the brief's own prompt, not one derived from the article
  const job = await jobOf(r.body.id);
  expect(job, 'an image job is queued for the post').toBeTruthy();
  expect(job?.brief.source).toBe('post_prompt');
  expect(job?.brief.prompt).toBe(g.prompt);
  expect(job?.brief.style).toBe('brand');

  // a dropped brief never reaches the picture job: the job is derived from the article
  const bad = await submit(key, {
    ...content(slug()),
    artDirection: { ...BRIEF, subject: 'a woman at a desk' },
  });
  expect(bad.status).toBe(201);
  const badJob = await jobOf(bad.body.id);
  expect(badJob?.brief.source).toBe('derived');
  expect(badJob?.brief.prompt).not.toContain('woman');

  // a render worker of this spec's own picks the job up first (oldest first) and brings three pictures
  const token = `aomv_${randomBytes(32).toString('base64url')}`;
  const workerId = randomUUID();
  await q(`INSERT INTO render_workers (id, name, token_hash, created_at) VALUES ($1, $2, $3, now())`, [
    workerId,
    `e2e art direction ${RUN}`,
    sha256(token),
  ]);
  await q(`UPDATE image_jobs SET created_at = '2000-01-01' WHERE id = $1`, [job?.id]);
  const firstKeyParts: string[] = [];
  const w = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { authorization: `Bearer ${token}` },
  });
  try {
    const claim = await w.post('/api/render/image-jobs/claim', { data: { version: '999.0.0' } });
    expect(claim.status(), await claim.text()).toBe(200);
    const c = await claim.json();
    expect(c.jobId).toBe(job?.id);
    expect(c.input.prompt).toBe(g.prompt);
    expect(c.input.prompt).toContain(BRIEF.subject);

    const files: Record<string, { sha256: string; size: number }> = {};
    for (let n = 1; n <= 3; n++) {
      for (const size of SIZES) {
        const [wd, ht] = size.split('x').map(Number) as [number, number];
        const body = png(wd, ht, 40 * n);
        const name = `c${n}-${size}.png`;
        const put = await w.put(c.uploadUrls[name], {
          data: body,
          headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': sha256(body) },
        });
        expect(put.ok(), `${name}: ${await put.text()}`).toBeTruthy();
        files[name] = { sha256: sha256(body), size: body.length };
        if (n === 1) firstKeyParts.push(sha256(body));
      }
    }
    const done = await w.post(`/api/render/image-jobs/${c.jobId}/complete`, {
      data: { attempt: c.attempt, files },
    });
    expect(done.ok(), await done.text()).toBeTruthy();
    expect(await done.json()).toEqual({ status: 'done', candidates: 3, picked: true });
  } finally {
    await q(`UPDATE render_workers SET revoked_at = now() WHERE id = $1`, [workerId]);
    await w.dispose();
  }

  // the picture replaces the stock cover; the brief and its prompt stay on the post
  const pictureKey = sha256(firstKeyParts.join('\n'));
  const admin = await (await platform.get(`/api/platform/blog/posts/${r.body.id}`)).json();
  const after = admin.coverImage.generated;
  expect(after.assetKey).toBe(pictureKey);
  expect(after.brief).toEqual(BRIEF);
  expect(after.prompt).toBe(g.prompt);
  expect(after.candidates).toHaveLength(3);
  expect(await eventTypes(r.body.id)).toEqual([
    'BlogPostSubmitted',
    'BlogPostCoverChosen',
    'BlogPostCoverChosen',
  ]);
  // and it is a candidate for the branded image (the video worker composes it; not running in this stack)
  const composable = await q<{ id: string }>(
    `SELECT id FROM blog_posts WHERE id=$1 AND content->'coverImage'->'generated'->>'assetKey' IS NOT NULL
       AND cover_composed IS NULL`,
    [r.body.id],
  );
  expect(composable).toHaveLength(1);

  // published: the page and the public JSON show the picture, never the brief
  const pub = await platform.post(`/api/platform/blog/posts/${r.body.id}/publish`);
  expect(pub.ok(), await pub.text()).toBeTruthy();
  const anon = await request.newContext({ baseURL: BASE_URL });
  const html = await (await anon.get(`/blog/${r.body.slug}`)).text();
  expect(html).toContain(`/blog/cover/g/${pictureKey}-1200x630.png`);
  expect(html).not.toContain('/blog/cover/ai-agents.png');
  for (const text of [BRIEF.subject, BRIEF.visualMetaphor, BRIEF.compositionNotes])
    expect(html).not.toContain(text);
  expect((await anon.get(`/blog/cover/g/${pictureKey}-1200x630.png`)).status()).toBe(200);
  await anon.dispose();
  const json = await (await platform.get(`/api/blog/posts/${r.body.slug}`)).json();
  expect(json.coverImage.generated?.assetKey).toBe(pictureKey);
  // a cover with a picture shows its prompt as any generated cover does; the brief itself stays private
  expect(json.coverImage.generated).not.toHaveProperty('brief');
  const { prompt: _prompt, ...rest } = json.coverImage.generated;
  const shown = JSON.stringify({ ...json, coverImage: { ...json.coverImage, generated: rest } });
  for (const text of [BRIEF.subject, BRIEF.visualMetaphor, BRIEF.compositionNotes])
    expect(shown).not.toContain(text);
  await key.dispose();
});

test.describe('video draft thumbnail brief', () => {
  const LONG = JSON.parse(readFileSync(join(ROOT, 'packages/video/test/fixtures/agents-long.json'), 'utf8'));
  let before: unknown;
  const draft = (ref: string, extra: Record<string, unknown> = {}) => ({
    kind: 'article',
    format: 'long',
    ref,
    script: { ...LONG, kind: 'article', ref },
    ...extra,
  });

  test.beforeAll(async () => {
    before = (await q<{ value: unknown }>(`SELECT value FROM platform_settings WHERE key='video_posts'`))[0]
      ?.value;
    const res = await platform.patch('/api/platform/video/settings', { data: { enabled: true } });
    expect(res.ok(), await res.text()).toBeTruthy();
  });
  test.afterAll(async () => {
    if (before === undefined) await q(`DELETE FROM platform_settings WHERE key='video_posts'`);
    else
      await q(`UPDATE platform_settings SET value=$1::jsonb WHERE key='video_posts'`, [
        JSON.stringify(before),
      ]);
  });

  test('a clean thumbnail brief is stored on the video post and returned', async () => {
    const res = await platform.post('/api/platform/video/posts', {
      data: draft(`tb-ok-${RUN}`, {
        thumbnailBrief: { subject: BRIEF.subject, mood: 'calm', palette: ['#f00'] },
      }),
    });
    expect(res.status(), await res.text()).toBe(201);
    const post = await res.json();
    expect(post.thumbnailImage.generated.brief).toEqual({ subject: BRIEF.subject, mood: 'calm' });
    expect(post.thumbnailImage.generated.prompt).toContain(BRIEF.subject);
    const read = await (await platform.get(`/api/platform/video/posts/${post.id}`)).json();
    expect(read.thumbnailImage).toEqual(post.thumbnailImage);
    const row = (
      await q<{ thumbnail_brief: unknown }>('SELECT thumbnail_brief FROM video_posts WHERE id=$1', [post.id])
    )[0];
    expect(row?.thumbnail_brief).toEqual(post.thumbnailImage.generated);
  });

  test('a draft without a brief, or with a bad one, has no thumbnail field', async () => {
    for (const [ref, extra] of [
      [`tb-none-${RUN}`, {}],
      [`tb-person-${RUN}`, { thumbnailBrief: { subject: 'A portrait of a woman' } }],
      [`tb-logo-${RUN}`, { thumbnailBrief: { subject: 'A harbour with the company logo' } }],
    ] as const) {
      const res = await platform.post('/api/platform/video/posts', { data: draft(ref, extra) });
      expect(res.status(), `${ref}: ${await res.text()}`).toBe(201);
      const post = await res.json();
      expect(post, ref).not.toHaveProperty('thumbnailImage');
      const row = (
        await q<{ thumbnail_brief: unknown }>('SELECT thumbnail_brief FROM video_posts WHERE id=$1', [
          post.id,
        ])
      )[0];
      expect(row?.thumbnail_brief, ref).toBeNull();
    }
  });
});
