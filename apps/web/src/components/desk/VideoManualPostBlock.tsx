/** Instagram refused a video and its Reels copy: the links the owner needs to post it by hand. */
export function VideoManualPostBlock({ data }: { data: unknown }) {
  const d = (data ?? {}) as { downloadPath?: unknown; postPath?: unknown };
  const download =
    typeof d.downloadPath === 'string' && d.downloadPath.startsWith('/api/') ? d.downloadPath : null;
  const post = typeof d.postPath === 'string' && d.postPath.startsWith('/') ? d.postPath : null;
  if (!download && !post) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-4 text-sm" data-testid="video-manual-post">
      {download && (
        <a className="text-brand hover:underline" href={download} data-testid="video-manual-download">
          Download the Reels copy
        </a>
      )}
      {post && (
        <a className="text-brand hover:underline" href={post} data-testid="video-manual-open">
          Open the video post
        </a>
      )}
    </div>
  );
}
