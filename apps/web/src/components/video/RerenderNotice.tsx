import type { VideoDestination, VideoShare } from '@aom/shared';
import { DESTINATION_LABEL } from '../../lib/video-schedule.ts';
import { Button, Callout } from '../ui.tsx';

/** An Instagram share whose file Instagram refused: only a new render helps, so there is no "retry" for it. */
export const needsRerender = (
  s: Pick<VideoShare, 'status' | 'fileRejection' | 'reelsCopy'> | undefined,
): boolean =>
  s?.status === 'failed' &&
  (s.fileRejection === 'needs_rerender' ||
    // a file that meets the rules can be retried while its Reels copy was not refused (the retry makes or sends the copy)
    (s.fileRejection === 'rejected_compliant' &&
      !!s.reelsCopy &&
      (s.reelsCopy.status === 'refused' || s.reelsCopy.status === 'accepted')) ||
    s.fileRejection === 'check_failed');

/**
 * "Instagram needs a new render", with the reasons from the Reels check as visible text (no tooltip, nothing that needs
 * hover: it reads the same on a touch screen) and the one "Render again and retry" action.
 */
export function RerenderNotice({
  share,
  postId,
  onRerender,
  loading,
}: {
  share: VideoShare;
  postId: string;
  onRerender: () => void;
  loading?: boolean;
}) {
  const failed = share.reelsCheck?.failed ?? [];
  return (
    <Callout
      tone="warning"
      title="Instagram needs a new render"
      data-testid="needs-rerender"
      actions={
        <Button size="sm" loading={loading} onClick={onRerender} data-testid="rerender-instagram">
          Render again and retry {DESTINATION_LABEL[share.network as VideoDestination] ?? share.network}
        </Button>
      }
    >
      {share.reelsCopy?.status === 'refused' ? (
        <div data-testid="reels-copy-refused">
          <p>Instagram refused the original and the Reels copy. Post it by hand, or re-render it.</p>
          {share.reelsCopy.originalError && <p>Original: {share.reelsCopy.originalError}</p>}
          {share.reelsCopy.copyError && <p>Copy: {share.reelsCopy.copyError}</p>}
          {share.reelsCopy.downloadable && (
            <a
              className="text-brand hover:underline"
              href={`/api/platform/video/posts/${postId}/shares/instagram/reels-copy.mp4`}
              data-testid="reels-copy-download"
            >
              Download the Reels copy
            </a>
          )}
        </div>
      ) : share.fileRejection === 'rejected_compliant' ? (
        <p>
          The file meets the Reels rules; Instagram still refused it twice. Re-render it or check the account.
        </p>
      ) : share.fileRejection === 'check_failed' ? (
        <p>Instagram refused the file and it could not be checked. Re-render it.</p>
      ) : failed.length > 0 ? (
        <ul className="list-disc pl-4" data-testid="rerender-reasons">
          {failed.map((f) => (
            <li key={f.rule}>{f.message}</li>
          ))}
        </ul>
      ) : (
        <p>{share.error ?? 'Instagram refused the video file.'}</p>
      )}
    </Callout>
  );
}

/** Which file Instagram got, as one line (nothing when it got the original). */
export function ReelsCopyLine({ share }: { share: VideoShare }) {
  const c = share.reelsCopy;
  if (!c || (c.status !== 'accepted' && c.status !== 'made')) return null;
  const size = c.bytes
    ? `${(c.bytes / 1e6).toFixed(1)} MB, ${((c.videoKbps ?? 0) / 1000).toFixed(2)} Mbit/s`
    : '';
  return (
    <div className="mt-1 text-xs" data-testid="reels-copy-line">
      {c.status === 'accepted'
        ? `Instagram got the Reels copy${size ? ` (${size})` : ''}`
        : share.status === 'failed'
          ? c.downloadable
            ? 'A Reels copy is ready; Retry sends it to Instagram'
            : 'Retry makes the Reels copy again and sends it to Instagram'
          : 'Sending a Reels copy to Instagram'}
    </div>
  );
}
