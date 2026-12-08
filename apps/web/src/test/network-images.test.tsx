import type { BlogPost } from '@aom/shared';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { NetworkImages } from '../components/blog/NetworkImages.tsx';

const K = 'ab'.repeat(32);
const G = 'cd'.repeat(32);

const post = (over: Partial<BlogPost> = {}) =>
  ({
    id: '11111111-1111-4111-8111-111111111111',
    title: 'A first article about agents',
    coverImage: { defaultKey: 'ai-agents', alt: 'An abstract picture' },
    ...over,
  }) as BlogPost;

const stockImages: BlogPost['coverImages'] = [
  { target: 'blog', source: 'stock', size: '1200x630', url: '/blog/cover/ai-agents.png' },
  { target: 'facebook', source: 'stock', size: '1200x630', url: '/blog/cover/ai-agents.png' },
  { target: 'youtube', source: 'video', size: null, url: null },
  { target: 'instagram', source: 'video', size: null, url: null },
];
const composedImages: BlogPost['coverImages'] = [
  { target: 'blog', source: 'composed', size: '1200x630', url: `/blog/cover/g/${K}-1200x630.png` },
  { target: 'youtube', source: 'composed', size: '1280x720', url: `/blog/cover/g/${K}-1280x720.png` },
  { target: 'instagram', source: 'video', size: null, url: null },
];

describe('NetworkImages', () => {
  it('shows the branded picture per network, with the square one stored but not posted', () => {
    render(
      <NetworkImages
        post={post({
          coverImages: composedImages,
          squareImageUrl: `/blog/cover/g/${K}-1080x1080.png`,
          composedCover: { assetKey: K, backgroundKey: G, title: 'A first article about agents' },
        })}
      />,
    );
    const blog = screen.getByTestId('network-images-blog');
    expect(within(blog).getByText('Branded picture')).toBeTruthy();
    expect(within(blog).getByRole('img').getAttribute('src')).toBe(`/blog/cover/g/${K}-1200x630.png`);
    const yt = screen.getByTestId('network-images-youtube');
    expect(within(yt).getByRole('img').getAttribute('src')).toBe(`/blog/cover/g/${K}-1280x720.png`);
    const ig = screen.getByTestId('network-images-instagram');
    expect(ig.textContent).toContain('Gets the video only.');
    expect(ig.textContent).toContain("this square picture is the Reel's cover");
    expect(within(ig).getByRole('img').getAttribute('src')).toBe(`/blog/cover/g/${K}-1080x1080.png`);
    // no keys or ids in the visible text
    const text = screen.getByTestId('network-images').textContent ?? '';
    expect(text).not.toContain(K);
    expect(text).not.toContain(G);
    expect(text).not.toContain('11111111');
    expect(screen.queryByTestId('network-images-pending')).toBeNull();
  });

  it('without a branded picture: the standard picture and the video thumbnail', () => {
    render(<NetworkImages post={post({ coverImages: stockImages, squareImageUrl: null })} />);
    expect(within(screen.getByTestId('network-images-blog')).getByText('Standard picture')).toBeTruthy();
    const yt = screen.getByTestId('network-images-youtube');
    expect(yt.textContent).toContain("The video's own thumbnail");
    expect(within(yt).queryByRole('img')).toBeNull();
    expect(within(screen.getByTestId('network-images-instagram')).queryByRole('img')).toBeNull();
  });

  it('says when the branded picture is being made', () => {
    render(<NetworkImages post={post({ coverImages: stockImages, composedPending: true })} />);
    expect(screen.getByTestId('network-images-pending').textContent).toContain('being made');
  });

  it('shows nothing for a post without the list (older server)', () => {
    const { container } = render(<NetworkImages post={post()} />);
    expect(container.textContent).toBe('');
  });
});
