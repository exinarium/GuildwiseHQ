import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BlogContent, PublicBlogPostFull } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { coverUrl, parseCoverAssetFile, socialCoverSize } from '../src/blog/cover.ts';
import { listPage, postPage, rssFeed } from '../src/blog/render.ts';
import { coverAssetKey, coverImageProblem, keepGeneratedCover } from '../src/commands/blog-cover.ts';
import { coverImages, solidPng } from './helpers/png.ts';

const origin = 'https://aom.test';
const key = 'ab'.repeat(32);
const generated = { assetKey: key, prompt: 'A calm office', style: 'brand' };

describe('coverUrl', () => {
  it('is the stock cover without a generated one (the exact old URL)', () => {
    expect(coverUrl(origin, { defaultKey: 'how-to' })).toBe('https://aom.test/blog/cover/how-to.png');
    expect(coverUrl(origin, { defaultKey: 'release' }, '1080x1080')).toBe(
      'https://aom.test/blog/cover/release.png',
    );
  });
  it('is the generated asset of each size with one', () => {
    for (const size of ['1200x630', '1080x1080', '1280x720'] as const)
      expect(coverUrl(origin, { defaultKey: 'how-to', generated }, size)).toBe(
        `https://aom.test/blog/cover/g/${key}-${size}.png`,
      );
    expect(coverUrl(origin, { defaultKey: 'how-to', generated })).toBe(
      `https://aom.test/blog/cover/g/${key}-1200x630.png`,
    );
  });
  it('falls back to the stock cover for a malformed stored key', () => {
    expect(coverUrl(origin, { defaultKey: 'how-to', generated: { assetKey: '../x' } })).toBe(
      'https://aom.test/blog/cover/how-to.png',
    );
  });
  it('Instagram is square, the other networks get the card size', () => {
    expect(socialCoverSize('instagram')).toBe('1080x1080');
    for (const n of ['facebook', 'linkedin', 'x', 'bluesky', 'youtube', 'tiktok'] as const)
      expect(socialCoverSize(n)).toBe('1200x630');
  });
});

describe('parseCoverAssetFile', () => {
  it('parses a valid file name', () => {
    expect(parseCoverAssetFile(`${key}-1280x720.png`)).toEqual({ assetKey: key, size: '1280x720' });
  });
  it.each([
    '',
    `${key}-999x999.png`,
    `${key}-1200x630.jpg`,
    `${'AB'.repeat(32)}-1200x630.png`,
    `${key.slice(1)}-1200x630.png`,
    `../${key}-1200x630.png`,
    `${key}-1200x630.png/..`,
    `a/${key}-1200x630.png`,
    '../../etc/passwd',
    '/etc/passwd',
    `${key}-1200x630.png\n`,
    `${key}-1200x630.png?x=1`,
  ])('refuses %j', (f) => {
    expect(parseCoverAssetFile(f)).toBeNull();
  });
});

describe('cover images', () => {
  it('accepts a PNG of the right size and refuses anything else', () => {
    expect(coverImageProblem(solidPng(1200, 630), '1200x630')).toBeNull();
    expect(coverImageProblem(solidPng(1200, 631), '1200x630')).toMatch(/1200x631/);
    expect(coverImageProblem(Buffer.alloc(0), '1200x630')).toMatch(/empty/);
    expect(coverImageProblem(Buffer.from('GIF89a'.padEnd(40, 'x')), '1200x630')).toMatch(/not a PNG/);
    expect(coverImageProblem(Buffer.alloc(5 * 1024 * 1024 + 1), '1200x630')).toMatch(/5 MB/);
    expect(coverImageProblem('x', '1200x630')).toMatch(/no image/);
  });
  it('the key is a content hash: same bytes same key, other bytes another key', () => {
    const a = coverAssetKey(coverImages());
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(coverAssetKey(coverImages())).toBe(a);
    expect(coverAssetKey(coverImages([1, 2, 3]))).not.toBe(a);
  });
  it('keepGeneratedCover carries the current cover over a revision that does not mention it', () => {
    const prev = { coverImage: { defaultKey: 'how-to', alt: 'Alt text', generated } } as BlogContent;
    const next = { coverImage: { defaultKey: 'ai-agents', alt: 'Other alt' } } as BlogContent;
    expect(keepGeneratedCover(next, prev).coverImage).toEqual({
      defaultKey: 'ai-agents',
      alt: 'Other alt',
      generated,
    });
    const other = { ...generated, assetKey: 'cd'.repeat(32) };
    const replaced = { coverImage: { ...next.coverImage, generated: other } } as BlogContent;
    expect(keepGeneratedCover(replaced, prev)).toBe(replaced);
    const plain = { coverImage: { defaultKey: 'how-to', alt: 'Alt text' } } as BlogContent;
    expect(keepGeneratedCover(next, plain)).toBe(next);
  });
});

describe('pages with a generated cover', () => {
  const post: PublicBlogPostFull = {
    slug: 'alpha',
    title: 'Alpha',
    summary: 'A summary',
    coverImage: { defaultKey: 'ai-agents', alt: 'Agents', generated },
    tags: ['ai-agents'],
    publishedAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-02T10:00:00.000Z',
    readingMinutes: 4,
    url: `${origin}/blog/alpha`,
    bodyMarkdown: 'Hello',
    sources: [],
    author: '',
  };
  const g = `https://aom.test/blog/cover/g/${key}-1200x630.png`;
  it('list card, hero, og:image, twitter:image, JSON-LD and RSS all use the 1200x630 asset', () => {
    expect(listPage(origin, { posts: [post], total: 1, page: 1, perPage: 12 })).toContain(`<img src="${g}"`);
    const page = postPage(origin, post, {}, {});
    expect(page).toContain(`<img class="cover" src="${g}" alt="Agents"`);
    expect(page).toContain(`<meta property="og:image" content="${g}">`);
    expect(page).toContain(`<meta name="twitter:image" content="${g}">`);
    expect(page).toContain(`"image":["${g}"]`);
    expect(page).not.toContain('/blog/cover/ai-agents.png');
    const rss = rssFeed(origin, [post]);
    expect(rss).toContain(`<img src="${g}" alt="Agents"`);
    expect(rss).toContain(`<enclosure url="${g}" type="image/png" length="0"/>`);
    expect(rss).toContain(`<media:content url="${g}" medium="image"/>`);
    expect(rss).not.toContain('/blog/cover/ai-agents.png');
  });
  it('without it, every one of them is the stock cover again', () => {
    const { generated: _g, ...stock } = post.coverImage;
    const p = { ...post, coverImage: stock };
    expect(postPage(origin, p, {}, {})).not.toContain('/blog/cover/g/');
    expect(rssFeed(origin, [p])).not.toContain('/blog/cover/g/');
    expect(postPage(origin, p, {}, {})).toContain('https://aom.test/blog/cover/ai-agents.png');
  });
});

describe('the only cover URL builder', () => {
  it('no server source but blog/cover.ts builds a /blog/cover/ URL', () => {
    const src = fileURLToPath(new URL('../src', import.meta.url));
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(src);
    const offenders = files
      .filter((f) => relative(src, f) !== join('blog', 'cover.ts'))
      .filter((f) =>
        /\/blog\/cover\/(g\/)?\$\{|['"`]\/blog\/cover\/['"`]\s*\+/.test(readFileSync(f, 'utf8')),
      );
    expect(offenders.map((f) => relative(src, f))).toEqual([]);
  });
});
