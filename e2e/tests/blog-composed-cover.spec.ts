import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { q } from '../support/db.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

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
function squarePng(n: number) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(n, 0);
  ihdr.writeUInt32BE(n, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + n * 3);
  for (let x = 0; x < n; x++) {
    row[1 + x * 3] = (x * 255) / n;
    row[2 + x * 3] = 120;
    row[3 + x * 3] = 200;
  }
  const raw = Buffer.concat(Array.from({ length: n }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const COMPOSED = sha('e2e-composed-cover');
const GENERATED = sha('e2e-composed-background');
const tag = randomUUID().slice(0, 8);
const COMPOSED_SLUG = `e2e-composed-${tag}`;
const STOCK_SLUG = `e2e-stock-${tag}`;
const STALE_SLUG = `e2e-stale-${tag}`;
const ids: string[] = [];

async function insertPost(slug: string, composed: object | null, generated: object | null) {
  const id = randomUUID();
  ids.push(id);
  const content = {
    slug,
    title: `Composed cover check ${slug}`,
    summary: 'A short summary for the composed cover end to end check.',
    bodyMarkdown: 'Body text of the post. '.repeat(20),
    coverImage: { defaultKey: 'automation', alt: 'Cover alt text', ...(generated ? { generated } : {}) },
    tags: ['automation'],
    sources: [],
    seo: {},
    social: {},
    aiDisclosure: {},
  };
  await q(
    `INSERT INTO blog_posts (id, slug, content, title, summary, tags, status, content_hash, published_at, created_at, updated_at, cover_composed)
     VALUES ($1,$2,$3,$4,$5,'{automation}','published',$6, now(), now(), now(), $7)`,
    [
      id,
      slug,
      JSON.stringify(content),
      content.title,
      content.summary,
      sha(slug),
      composed ? JSON.stringify(composed) : null,
    ],
  );
}

test.describe('composed blog cover', () => {
  test.beforeAll(async () => {
    for (const key of [COMPOSED, GENERATED]) {
      await q(
        `INSERT INTO blog_cover_assets (asset_key, size, bytes, sha256, data, created_at)
         VALUES ($1, '1200x630', $2, $3, $4, now()) ON CONFLICT DO NOTHING`,
        [key, PNG.length, sha('png'), PNG],
      );
    }
    await insertPost(
      COMPOSED_SLUG,
      { assetKey: COMPOSED, backgroundKey: GENERATED, title: `Composed cover check ${COMPOSED_SLUG}` },
      { assetKey: GENERATED },
    );
    await insertPost(
      STALE_SLUG,
      { assetKey: COMPOSED, backgroundKey: GENERATED, title: 'An old headline' },
      { assetKey: GENERATED },
    );
    await insertPost(STOCK_SLUG, null, null);
    const sq = squarePng(1080);
    for (const key of [COMPOSED, GENERATED]) {
      await q(
        `INSERT INTO blog_cover_assets (asset_key, size, bytes, sha256, data, created_at)
         VALUES ($1, '1080x1080', $2, $3, $4, now()) ON CONFLICT DO NOTHING`,
        [key, sq.length, sha('sq'), sq],
      );
    }
  });
  test.afterAll(async () => {
    await q('DELETE FROM blog_posts WHERE id = ANY($1)', [ids]);
    await q('DELETE FROM blog_cover_assets WHERE asset_key = ANY($1)', [[COMPOSED, GENERATED]]);
  });

  test('a post with a composed image uses it for og:image and twitter:image', async ({ request }) => {
    const res = await request.get(`/blog/${COMPOSED_SLUG}`);
    expect(res.status()).toBe(200);
    const html = await res.text();
    expect(html).toMatch(new RegExp(`property="og:image"[^>]*${COMPOSED}-1200x630\\.png`));
    expect(html).toMatch(new RegExp(`name="twitter:image"[^>]*${COMPOSED}-1200x630\\.png`));
    expect(html).not.toContain(`${GENERATED}-1200x630`);
    const img = await request.get(`/blog/cover/g/${COMPOSED}-1200x630.png`);
    expect(img.status()).toBe(200);
  });

  test('a composed image whose title differs from the post falls back to the generated cover', async ({
    request,
  }) => {
    const html = await (await request.get(`/blog/${STALE_SLUG}`)).text();
    expect(html).toMatch(new RegExp(`property="og:image"[^>]*${GENERATED}-1200x630\\.png`));
    expect(html).not.toContain(`${COMPOSED}-1200x630`);
  });

  test('a post without a composed image keeps the stock cover', async ({ request }) => {
    const html = await (await request.get(`/blog/${STOCK_SLUG}`)).text();
    expect(html).toMatch(/property="og:image"[^>]*\/blog\/cover\/automation\.png/);
    expect(html).not.toContain('/blog/cover/g/');
  });

  test('the Instagram Reel cover: a post square is served as JPEG; other keys answer 404', async ({
    request,
  }) => {
    const ok = await request.get(`/blog/cover/g/${COMPOSED}-1080x1080.jpg`);
    expect(ok.status()).toBe(200);
    expect(ok.headers()['content-type']).toContain('image/jpeg');
    const body = await ok.body();
    expect([body[0], body[1]]).toEqual([0xff, 0xd8]);
    // a generated background with a 1080 row is not a post's composed square
    expect((await request.get(`/blog/cover/g/${GENERATED}-1080x1080.jpg`)).status()).toBe(404);
    expect((await request.get(`/blog/cover/g/${sha('nothing')}-1080x1080.jpg`)).status()).toBe(404);
    // the PNG branch is unchanged
    expect((await request.get(`/blog/cover/g/${COMPOSED}-1080x1080.png`)).status()).toBe(200);
  });
});
