import type { BlogPost } from '@aom/shared';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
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

  const comp = (
    state: NonNullable<BlogPost['composition']>['state'],
    over: Partial<NonNullable<BlogPost['composition']>> = {},
  ): BlogPost['composition'] => ({ state, error: null, retryAt: null, ...over });

  it.each(['queued', 'running'] as const)('says the branded picture is being made while %s', (state) => {
    render(
      <NetworkImages
        post={post({ coverImages: stockImages, composition: comp(state) })}
        onRetry={() => {}}
      />,
    );
    expect(screen.getByTestId('network-images-pending').textContent).toContain('being made');
    expect(screen.queryByTestId('network-images-failed')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('failed: says so with the reason and the automatic retry time, and "Try again" calls onRetry', () => {
    const onRetry = vi.fn();
    const retryAt = '2026-12-10T10:30:00.000Z';
    render(
      <NetworkImages
        post={post({
          coverImages: stockImages,
          composition: comp('failed', { error: 'browser launch failed', retryAt }),
        })}
        onRetry={onRetry}
      />,
    );
    expect(screen.queryByTestId('network-images-pending')).toBeNull();
    const failed = screen.getByTestId('network-images-failed');
    expect(failed.textContent).toContain('The branded picture could not be made.');
    const reason = within(failed).getByText('Reason: browser launch failed');
    expect(reason.getAttribute('title')).toBe('browser launch failed');
    const time = new Date(retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    expect(failed.textContent).toContain(`It is tried again by itself at ${time}.`);
    fireEvent.click(within(failed).getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('failed without a reason: the heading and the button, no reason line; disabled while retrying', () => {
    render(
      <NetworkImages
        post={post({ coverImages: stockImages, composition: comp('failed') })}
        onRetry={() => {}}
        retrying
        retryError={new Error('The post has nothing to compose.')}
      />,
    );
    const failed = screen.getByTestId('network-images-failed');
    expect(failed.textContent).not.toContain('Reason:');
    expect(failed.textContent).not.toContain('tried again by itself');
    expect((within(failed).getByRole('button', { name: 'Try again' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(within(failed).getByRole('alert').textContent).toContain('nothing to compose');
  });

  it('composed: the branded picture, no progress line', () => {
    render(<NetworkImages post={post({ coverImages: composedImages, composition: comp('composed') })} />);
    expect(within(screen.getByTestId('network-images-blog')).getByText('Branded picture')).toBeTruthy();
    expect(screen.queryByTestId('network-images-pending')).toBeNull();
    expect(screen.queryByTestId('network-images-failed')).toBeNull();
  });

  it('stock-only (none) or no state: no progress at all, even with the old composedPending flag on', () => {
    for (const composition of [comp('none'), undefined]) {
      const { unmount } = render(
        <NetworkImages
          post={post({ coverImages: stockImages, composedPending: true, composition })}
          onRetry={() => {}}
        />,
      );
      expect(screen.queryByTestId('network-images-pending')).toBeNull();
      expect(screen.queryByTestId('network-images-failed')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      unmount();
    }
  });

  it('after a title or background change: being made again, and the old branded picture is gone', () => {
    const { rerender } = render(
      <NetworkImages post={post({ coverImages: composedImages, composition: comp('composed') })} />,
    );
    expect(within(screen.getByTestId('network-images-blog')).getByText('Branded picture')).toBeTruthy();
    rerender(<NetworkImages post={post({ coverImages: stockImages, composition: comp('queued') })} />);
    expect(screen.getByTestId('network-images-pending').textContent).toContain('being made');
    expect(screen.queryAllByText('Branded picture')).toHaveLength(0);
  });

  it('shows nothing for a post without the list (older server)', () => {
    const { container } = render(<NetworkImages post={post()} />);
    expect(container.textContent).toBe('');
  });
});
