import type { PublicBlogPost, PublicBlogPostFull, Release } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { listPage, postPage, releasePage, releasesIndexPage, rssFeed } from '../src/blog/render.ts';

// Golden output of every page that shows a cover, for posts WITHOUT a generated cover. These snapshots were taken
// before generated covers existed: they must never change for such posts.
const origin = 'https://aom.test';
const full = (slug: string, key: string, over: Partial<PublicBlogPostFull> = {}): PublicBlogPostFull => ({
  slug,
  title: `Title of ${slug}`,
  summary: `A summary of ${slug} that is long enough to read like one.`,
  coverImage: { defaultKey: key, alt: `Cover of ${slug}` },
  tags: [key],
  publishedAt: '2026-10-01T10:00:00.000Z',
  updatedAt: '2026-10-02T10:00:00.000Z',
  readingMinutes: 4,
  url: `${origin}/blog/${slug}`,
  bodyMarkdown: `Hello **${slug}**\n\n[internal](/blog/other)\n\n## A heading\n\nText.`,
  sources: [{ title: 'Source', url: 'https://example.com/a' }],
  author: '',
  ...over,
});
const posts = [
  full('alpha-post', 'ai-agents'),
  full('beta-post', 'how-to', { origin: 'manual', author: 'Jane Writer' } as Partial<PublicBlogPostFull>),
];
const release: Release = {
  version: '1.4.0',
  date: '2026-11-03',
  intro: 'A release.',
  sections: { added: ['A thing'], changed: [], fixed: ['A bug'] },
  whatsNew: [{ id: 'one', title: 'New board', date: '2026-11-03', body: 'The board is new.' }],
} as unknown as Release;

describe('cover golden output (posts without a generated cover)', () => {
  it('list page', async () => {
    const html = listPage(origin, { posts: posts as PublicBlogPost[], total: 2, page: 1, perPage: 12 });
    await expect(html).toMatchFileSnapshot('./__snapshots__/blog-cover-golden/list.html.snap');
  });
  it('article page (hero, og:image, twitter:image, JSON-LD)', async () => {
    for (const p of posts)
      await expect(postPage(origin, p, {}, { model: 'm', agentName: 'a' })).toMatchFileSnapshot(
        `./__snapshots__/blog-cover-golden/post-${p.slug}.html.snap`,
      );
  });
  it('RSS feed', async () => {
    await expect(rssFeed(origin, posts)).toMatchFileSnapshot(
      './__snapshots__/blog-cover-golden/rss.xml.snap',
    );
  });
  it('release pages', async () => {
    await expect(releasePage(origin, release)).toMatchFileSnapshot(
      './__snapshots__/blog-cover-golden/release.html.snap',
    );
    await expect(releasesIndexPage(origin, [release])).toMatchFileSnapshot(
      './__snapshots__/blog-cover-golden/releases.html.snap',
    );
  });
});
