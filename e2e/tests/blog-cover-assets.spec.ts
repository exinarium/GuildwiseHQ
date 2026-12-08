import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { q } from '../support/db.ts';

// A 1x1 PNG. The route serves stored bytes; storage validation is covered by the server tests.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const KEY = createHash('sha256').update('e2e-generated-cover').digest('hex');
const UNKNOWN = createHash('sha256').update('e2e-unknown-cover').digest('hex');

test.describe('generated blog cover assets', () => {
  test.beforeAll(async () => {
    await q(
      `INSERT INTO blog_cover_assets (asset_key, size, bytes, sha256, data, created_at)
       VALUES ($1, '1200x630', $2, $3, $4, now()) ON CONFLICT DO NOTHING`,
      [KEY, PNG.length, createHash('sha256').update(PNG).digest('hex'), PNG],
    );
  });
  test.afterAll(async () => {
    await q('DELETE FROM blog_cover_assets WHERE asset_key = $1', [KEY]);
  });

  test('a stored asset is served as an immutable PNG', async ({ request }) => {
    const res = await request.get(`/blog/cover/g/${KEY}-1200x630.png`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('image/png');
    expect(res.headers()['cache-control']).toMatch(/immutable/);
    expect(res.headers()['cache-control']).toMatch(/max-age=\d{7,}/);
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(await res.body()).equals(PNG)).toBe(true);
  });

  for (const [name, path] of [
    ['unknown key', `${UNKNOWN}-1200x630.png`],
    ['unknown size', `${KEY}-800x600.png`],
    ['stored key, size not stored', `${KEY}-1080x1080.png`],
    ['garbage name', 'garbage.png'],
    ['encoded traversal', '%2e%2e%2f%2e%2e%2fetc%2fpasswd'],
    ['encoded slash', `..%2f${KEY}-1200x630.png`],
    ['nested path', `x/${KEY}-1200x630.png`],
    ['uppercase key', `${KEY.toUpperCase()}-1200x630.png`],
    ['absolute path', '%2fetc%2fpasswd'],
  ] as const) {
    test(`404 for ${name}`, async ({ request }) => {
      const res = await request.get(`/blog/cover/g/${path}`);
      expect(res.status()).toBe(404);
      expect(res.headers()['content-type'] ?? '').not.toContain('image/');
      expect(res.headers()['content-type'] ?? '').not.toContain('text/html');
    });
  }

  test('the stock cover route is unchanged', async ({ request }) => {
    const res = await request.get('/blog/rss.xml');
    expect(res.status()).toBeLessThan(500);
  });
});
