import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { q } from '../support/db.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const COMPOSED = sha('e2e-composed-cover');
const GENERATED = sha('e2e-composed-background');
const tag = randomUUID().slice(0, 8);
const COMPOSED_SLUG = `e2e-composed-${tag}`;
const STOCK_SLUG = `e2e-stock-${tag}`;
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
      { assetKey: COMPOSED, backgroundKey: GENERATED, title: 'x' },
      { assetKey: GENERATED },
    );
    await insertPost(STOCK_SLUG, null, null);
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

  test('a post without a composed image keeps the stock cover', async ({ request }) => {
    const html = await (await request.get(`/blog/${STOCK_SLUG}`)).text();
    expect(html).toMatch(/property="og:image"[^>]*\/blog\/cover\/automation\.png/);
    expect(html).not.toContain('/blog/cover/g/');
  });
});
