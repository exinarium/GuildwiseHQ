import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { VideoManualPostBlock } from '../components/desk/VideoManualPostBlock.tsx';
import { needsRerender, ReelsCopyLine } from '../components/video/RerenderNotice.tsx';

const copy = (status: 'made' | 'accepted' | 'refused' | 'transcode_failed') => ({
  status,
  bytes: 9_600_000,
  videoKbps: 1380,
  sizeOk: true,
  passes: 1,
  downloadable: true,
  originalError: null,
  copyError: null,
  warnings: [],
});
const share = (over: object) =>
  ({ network: 'instagram', status: 'failed', url: null, error: 'x', ...over }) as never;

describe('Reels copy UI', () => {
  it('says which file Instagram got', () => {
    render(<ReelsCopyLine share={share({ reelsCopy: copy('accepted') })} />);
    expect(screen.getByTestId('reels-copy-line').textContent).toContain(
      'Instagram got the Reels copy (9.6 MB',
    );
  });
  it('shows nothing when Instagram got the original', () => {
    const { container } = render(<ReelsCopyLine share={share({})} />);
    expect(container.textContent).toBe('');
  });
  it('a compliant file with no copy tried can be retried as it is; a refused copy needs a re-render', () => {
    expect(needsRerender(share({ fileRejection: 'rejected_compliant' }))).toBe(false);
    expect(
      needsRerender(share({ fileRejection: 'rejected_compliant', reelsCopy: copy('transcode_failed') })),
    ).toBe(false);
    expect(needsRerender(share({ fileRejection: 'rejected_compliant', reelsCopy: copy('refused') }))).toBe(
      true,
    );
  });
  it('a share that failed after the copy was made can be retried; an accepted copy still needs a re-render', () => {
    expect(needsRerender(share({ fileRejection: 'rejected_compliant', reelsCopy: copy('made') }))).toBe(
      false,
    );
    expect(needsRerender(share({ fileRejection: 'rejected_compliant', reelsCopy: copy('accepted') }))).toBe(
      true,
    );
  });
  it('a made copy on a failed share says Retry sends it, not that it is being sent', () => {
    render(<ReelsCopyLine share={share({ reelsCopy: copy('made') })} />);
    const line = screen.getByTestId('reels-copy-line').textContent;
    expect(line).toBe('A Reels copy is ready; Retry sends it to Instagram');
    expect(line).not.toMatch(/render/);
  });
  it('a made copy that is gone on a failed share says Retry makes it again', () => {
    render(<ReelsCopyLine share={share({ reelsCopy: { ...copy('made'), downloadable: false } })} />);
    expect(screen.getByTestId('reels-copy-line').textContent).toBe(
      'Retry makes the Reels copy again and sends it to Instagram',
    );
  });
  it('a made copy on a pending share is being sent', () => {
    render(<ReelsCopyLine share={share({ status: 'pending', reelsCopy: copy('made') })} />);
    expect(screen.getByTestId('reels-copy-line').textContent).toBe('Sending a Reels copy to Instagram');
  });
  it('the Desk block links the download and the post', () => {
    render(
      <VideoManualPostBlock
        data={{
          downloadPath: '/api/platform/video/posts/p/shares/instagram/reels-copy.mp4',
          postPath: '/platform/blog?tab=videos',
        }}
      />,
    );
    expect(screen.getByTestId('video-manual-download').getAttribute('href')).toContain('reels-copy.mp4');
    expect(screen.getByTestId('video-manual-open')).toBeTruthy();
  });
});
