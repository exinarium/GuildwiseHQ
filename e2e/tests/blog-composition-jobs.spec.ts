import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { type APIRequestContext, expect, request, test } from '@playwright/test';
import { q } from '../support/db.ts';
import { BASE_URL } from '../support/env.ts';

// Composition jobs of branded blog covers: the remote render worker claims one over the render API, uploads three PNGs
// to the composition upload prefix and completes; a title change between claim and complete closes the job as stale.
test.describe.configure({ mode: 'serial' });

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
function crc(buf: Buffer) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer) {
  const t = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(t));
  return Buffer.concat([len, t, c]);
}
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
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const SIZES = ['1200x630', '1080x1080', '1280x720'] as const;
const tag = randomUUID().slice(0, 8);
const BG = sha(`e2e-composition-bg-${tag}`);
const token = `aomv_${randomBytes(32).toString('base64url')}`;
const workerId = randomUUID();
let w: APIRequestContext;
const postIds: string[] = [];

async function insertPost(slug: string, generated: object | null, status = 'published') {
  const id = randomUUID();
  postIds.push(id);
  const title = `Composition job check ${slug}`;
  const content = {
    slug,
    title,
    summary: 'A short summary for the composition job end to end check.',
    bodyMarkdown: 'Body text of the post. '.repeat(20),
    coverImage: { defaultKey: 'automation', alt: 'Cover alt text', ...(generated ? { generated } : {}) },
    tags: ['automation'],
    sources: [],
    seo: {},
    social: {},
    aiDisclosure: {},
  };
  await q(
    `INSERT INTO blog_posts (id, slug, content, title, summary, tags, status, content_hash, published_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,'{automation}',$6,$7, now(), now(), '2000-01-01')`,
    [id, slug, JSON.stringify(content), title, content.summary, status, sha(slug)],
  );
  return { id, title };
}

async function claim() {
  const res = await w.post('/api/render/composition-jobs/claim', { data: { version: '999.0.0' } });
  return { res, body: res.status() === 200 ? await res.json() : null };
}

test.beforeAll(async () => {
  const bg = png(1280, 720, 90);
  await q(
    `INSERT INTO blog_cover_assets (asset_key, size, bytes, sha256, data, created_at)
     VALUES ($1, '1280x720', $2, $3, $4, now()) ON CONFLICT DO NOTHING`,
    [BG, bg.length, sha(bg), bg],
  );
  await q(`INSERT INTO render_workers (id, name, token_hash, created_at) VALUES ($1, $2, $3, now())`, [
    workerId,
    `e2e composition ${tag}`,
    sha(token),
  ]);
  w = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { authorization: `Bearer ${token}` } });
});

test.afterAll(async () => {
  await q(`UPDATE render_workers SET revoked_at = now() WHERE id = $1`, [workerId]);
  await q('DELETE FROM composition_jobs WHERE post_id = ANY($1)', [postIds]);
  await q('DELETE FROM blog_posts WHERE id = ANY($1)', [postIds]);
  await q('DELETE FROM blog_cover_assets WHERE asset_key = $1', [BG]);
  await w?.dispose();
});

test('a claim needs a valid worker token and a compatible version', async () => {
  const anon = await request.newContext({ baseURL: BASE_URL });
  const none = await anon.post('/api/render/composition-jobs/claim', { data: { version: '999.0.0' } });
  expect(none.status()).toBe(401);
  const bad = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { authorization: `Bearer aomv_${randomBytes(32).toString('base64url')}` },
  });
  expect(
    (await bad.post('/api/render/composition-jobs/claim', { data: { version: '999.0.0' } })).status(),
  ).toBe(401);
  const old = await w.post('/api/render/composition-jobs/claim', { data: { version: '0.0.1' } });
  expect(old.status()).toBe(409);
  expect((await old.json()).error.code).toBe('worker_outdated');
  await anon.dispose();
  await bad.dispose();
});

test('stock-only and rejected posts are never offered', async () => {
  const stock = await insertPost(`e2e-comp-stock-${tag}`, null);
  const rejected = await insertPost(`e2e-comp-rej-${tag}`, { assetKey: BG }, 'rejected');
  // nothing of this spec qualifies, so a claim (if the shared database has other work) is never one of these two
  const { body } = await claim();
  if (body) {
    await w.post(`/api/render/composition-jobs/${body.jobId}/fail`, {
      data: { attempt: body.attempt, message: 'e2e: not this spec' },
    });
    expect(body.input.headline).not.toBe(stock.title);
    expect(body.input.headline).not.toBe(rejected.title);
  }
});

test('claim, upload under the composition prefix and complete store the branded picture in three sizes', async () => {
  const post = await insertPost(`e2e-comp-ok-${tag}`, { assetKey: BG });
  const { res, body: c } = await claim();
  expect(res.status(), await res.text()).toBe(200);
  expect(c.input.headline).toBe(post.title);
  expect(c.input.kicker).toBe('New article');
  expect(typeof c.input.streamVersion).toBe('number');
  expect([...c.input.sizes].sort()).toEqual([...SIZES].sort());
  for (const url of Object.values(c.uploadUrls) as string[])
    expect(url.startsWith('/api/render/composition-uploads/')).toBe(true);
  expect(c.input.background.url.startsWith('/api/render/composition-jobs/')).toBe(true);

  // the post is running and not offered twice
  const running = await q<{ status: string }>('SELECT status FROM composition_jobs WHERE post_id = $1', [
    post.id,
  ]);
  expect(running[0]?.status).toBe('running');

  const bg = await w.get(c.input.background.url);
  expect(bg.status()).toBe(200);
  expect(sha(await bg.body())).toBe(c.input.background.sha256);

  const hb = await w.post(`/api/render/composition-jobs/${c.jobId}/heartbeat`, {
    data: { attempt: c.attempt },
  });
  expect(hb.status()).toBe(200);

  const files: Record<string, { sha256: string; size: number }> = {};
  for (const size of SIZES) {
    const [wd, ht] = size.split('x').map(Number) as [number, number];
    const body = png(wd, ht, 150);
    const name = `composed-${size}.png`;
    const put = await w.put(c.uploadUrls[name], {
      data: body,
      headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': sha(body) },
    });
    expect(put.ok(), `${name}: ${await put.text()}`).toBeTruthy();
    files[name] = { sha256: sha(body), size: body.length };
  }
  const done = await w.post(`/api/render/composition-jobs/${c.jobId}/complete`, {
    data: { attempt: c.attempt, files },
  });
  expect(done.status(), await done.text()).toBe(200);
  expect(await done.json()).toEqual({ status: 'done' });

  const [row] = await q<{ cover_composed: { title: string; backgroundKey: string; assetKey: string } }>(
    'SELECT cover_composed FROM blog_posts WHERE id = $1',
    [post.id],
  );
  expect(row?.cover_composed.title).toBe(post.title);
  expect(row?.cover_composed.backgroundKey).toBe(BG);
  const sizes = await q<{ size: string }>(
    'SELECT size FROM blog_cover_assets WHERE asset_key = $1 ORDER BY size',
    [row?.cover_composed.assetKey],
  );
  expect(sizes.map((s) => s.size).sort()).toEqual([...SIZES].sort());
  const og = await (await request.newContext({ baseURL: BASE_URL })).get(`/blog/e2e-comp-ok-${tag}`);
  expect(og.status()).toBe(200);
  expect(await og.text()).toContain(row?.cover_composed.assetKey);
});

test('a title change between claim and complete is stale: no failure counted, the old images are not used', async () => {
  const post = await insertPost(`e2e-comp-stale-${tag}`, { assetKey: BG });
  const { res, body: c } = await claim();
  expect(res.status(), await res.text()).toBe(200);
  expect(c.input.headline).toBe(post.title);
  const files: Record<string, { sha256: string; size: number }> = {};
  for (const size of SIZES) {
    const [wd, ht] = size.split('x').map(Number) as [number, number];
    const body = png(wd, ht, 20);
    const name = `composed-${size}.png`;
    const put = await w.put(c.uploadUrls[name], {
      data: body,
      headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': sha(body) },
    });
    expect(put.ok(), await put.text()).toBeTruthy();
    files[name] = { sha256: sha(body), size: body.length };
  }
  // the post changes after the claim: a new event on its stream makes the claimed version old
  await q(
    `INSERT INTO events (stream_id, stream_version, type, payload, created_at)
     SELECT 'blog-' || $1::text, COALESCE(max(stream_version), 0) + 1, 'BlogPostEdited', '{}'::jsonb, now()
     FROM events WHERE stream_id = 'blog-' || $1::text`,
    [post.id],
  ).catch(() => undefined);
  await q('UPDATE blog_posts SET title = $2 WHERE id = $1', [post.id, `${post.title} (new title)`]);
  const done = await w.post(`/api/render/composition-jobs/${c.jobId}/complete`, {
    data: { attempt: c.attempt, files },
  });
  expect(done.status(), await done.text()).toBe(200);
  expect(await done.json()).toEqual({ status: 'stale' });
  const [row] = await q<{ cover_composed: unknown }>('SELECT cover_composed FROM blog_posts WHERE id = $1', [
    post.id,
  ]);
  expect(row?.cover_composed ?? null).toBeNull();
  const [job] = await q<{ status: string; tries: number }>(
    'SELECT status, tries FROM composition_jobs WHERE post_id = $1',
    [post.id],
  );
  expect(job?.status).toBe('stale');
  expect(job?.tries).toBe(0);
  // the new title is offered again
  const next = await claim();
  expect(next.body?.input.headline).toBe(`${post.title} (new title)`);
});

test('three failed tries end as failed with the reason and no claim until Try again or the hour passes', async () => {
  const post = await insertPost(`e2e-comp-fail-${tag}`, { assetKey: BG });
  for (let i = 1; i <= 3; i++) {
    const { res, body: c } = await claim();
    expect(res.status(), `try ${i}: ${await res.text()}`).toBe(200);
    expect(c.input.headline).toBe(post.title);
    const f = await w.post(`/api/render/composition-jobs/${c.jobId}/fail`, {
      data: { attempt: c.attempt, message: 'e2e: browser did not start' },
    });
    expect(f.status(), await f.text()).toBe(200);
    expect((await f.json()).status).toBe(i < 3 ? 'retry' : 'failed');
  }
  const [job] = await q<{ status: string; error: string; not_before: string | null }>(
    'SELECT status, error, not_before FROM composition_jobs WHERE post_id = $1',
    [post.id],
  );
  expect(job?.status).toBe('failed');
  expect(job?.error).toContain('browser did not start');
  expect(job?.not_before).not.toBeNull();
  const again = await claim();
  expect(again.body?.input.headline).not.toBe(post.title);
  if (again.body)
    await w.post(`/api/render/composition-jobs/${again.body.jobId}/fail`, {
      data: { attempt: again.body.attempt, message: 'e2e: not this spec' },
    });
});
