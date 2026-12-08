import { describe, expect, it } from 'vitest';
import {
  BLOG_COVER_ASSET_FILE_RE,
  BLOG_COVER_ASSET_KEY_RE,
  BlogContentSchema,
  BlogGeneratedCoverSchema,
  DomainEventSchema,
} from '../src/index.ts';

const key = 'ab'.repeat(32);
const content = (coverImage: Record<string, unknown>) => ({
  slug: 'a-post',
  title: 'A post title here',
  summary: 's'.repeat(90),
  bodyMarkdown: 'b'.repeat(1200),
  coverImage,
  tags: ['ai-agents'],
});
const stock = { defaultKey: 'ai-agents', alt: 'An alt text' };
const gen = { assetKey: key, prompt: 'A calm office', style: 'brand' };

describe('coverImage.generated', () => {
  it('is optional: a cover without it parses unchanged', () => {
    const r = BlogContentSchema.parse(content(stock));
    expect(r.coverImage).toEqual(stock);
    expect('generated' in r.coverImage).toBe(false);
  });

  it('accepts a valid generated cover, with candidates', () => {
    const g = { ...gen, candidates: ['cd'.repeat(32), 'ef'.repeat(32)] };
    expect(BlogContentSchema.parse(content({ ...stock, generated: g })).coverImage.generated).toEqual(g);
  });

  it.each([
    ['63 characters', { ...gen, assetKey: 'a'.repeat(63) }],
    ['uppercase hex', { ...gen, assetKey: 'AB'.repeat(32) }],
    ['not hex', { ...gen, assetKey: 'g'.repeat(64) }],
    ['a path', { ...gen, assetKey: `../${'a'.repeat(61)}` }],
    ['empty prompt', { ...gen, prompt: '  ' }],
    ['long prompt', { ...gen, prompt: 'p'.repeat(2001) }],
    ['empty style', { ...gen, style: '' }],
    ['long style', { ...gen, style: 's'.repeat(101) }],
    ['9 candidates', { ...gen, candidates: Array.from({ length: 9 }, (_, i) => `${i}`.padStart(64, 'a')) }],
    ['duplicate candidates', { ...gen, candidates: [key, key] }],
    ['bad candidate', { ...gen, candidates: ['x'] }],
  ])('rejects %s', (_name, g) => {
    expect(BlogGeneratedCoverSchema.safeParse(g).success).toBe(false);
    const r = BlogContentSchema.safeParse(content({ ...stock, generated: g }));
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path.slice(0, 2)).toEqual(['coverImage', 'generated']);
  });

  it('rejects a missing assetKey on input, but the stored shape allows a cover that has no picture yet', () => {
    const g = { prompt: 'p', style: 's' };
    expect(BlogGeneratedCoverSchema.safeParse(g).success).toBe(false);
    expect(BlogContentSchema.safeParse(content({ ...stock, generated: g })).success).toBe(true);
  });

  it('still requires defaultKey and alt', () => {
    expect(BlogContentSchema.safeParse(content({ alt: 'An alt text', generated: gen })).success).toBe(false);
    expect(BlogContentSchema.safeParse(content({ defaultKey: 'ai-agents', generated: gen })).success).toBe(
      false,
    );
  });

  it('key and file patterns are anchored', () => {
    expect(BLOG_COVER_ASSET_KEY_RE.test(key)).toBe(true);
    expect(BLOG_COVER_ASSET_KEY_RE.test(`${key}\n`)).toBe(false);
    expect(BLOG_COVER_ASSET_FILE_RE.test(`${key}-1080x1080.png`)).toBe(true);
    expect(BLOG_COVER_ASSET_FILE_RE.test(`${key}-1080x1080.png/x`)).toBe(false);
    expect(BLOG_COVER_ASSET_FILE_RE.test(`x/${key}-1080x1080.png`)).toBe(false);
    expect(BLOG_COVER_ASSET_FILE_RE.test(`${key}-999x999.png`)).toBe(false);
  });

  it('BlogPostCoverChosen accepts a cover or null', () => {
    const base = { postId: '0b6f2a52-5d3c-4a34-9a51-2d7f1f0e9a11', by: {} };
    for (const generated of [gen, null])
      expect(
        DomainEventSchema.safeParse({ type: 'BlogPostCoverChosen', payload: { ...base, generated } }).success,
      ).toBe(true);
    expect(
      DomainEventSchema.safeParse({
        type: 'BlogPostCoverChosen',
        payload: { ...base, generated: { ...gen, assetKey: 'x' } },
      }).success,
    ).toBe(false);
  });
});
