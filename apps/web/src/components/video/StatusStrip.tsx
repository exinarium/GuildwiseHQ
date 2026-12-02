import type { VideoPost, VideoStatus } from '@aom/shared';
import { formatDateTime } from '../../lib/time.ts';
import { slotLabel } from '../../lib/video-schedule.ts';
import { Badge, Callout } from '../ui.tsx';

export interface WorkerState {
  label: string;
  running: boolean;
  lastSeen: string | null;
  /** The application version the worker reported (null: none, or a server that does not report versions). */
  version: string | null;
  /** The worker is older than the server (or reports no version); always false on a server without versions. */
  outdated: boolean;
  /** The server's version, the reference for `outdated` (from the status, never the browser's own build). */
  serverVersion: string | null;
  /** "Rendering <post title>" while the worker is alive and holds a render; null otherwise (never for an offline worker). */
  activity: string | null;
}
/**
 * One state per worker role: the render worker (renders shortly before a slot) and the publish worker (uploads, posts at
 * the slot, cleans up), from `status.render` / `status.publish`; the combined `status.worker` for a server that has one heartbeat.
 */
export function workerStates(
  status: Pick<VideoStatus, 'worker' | 'render' | 'publish'> & Partial<Pick<VideoStatus, 'serverVersion'>>,
): WorkerState[] {
  const w = (status.render || status.publish
    ? { render: status.render, publish: status.publish }
    : status.worker) as unknown as Record<string, unknown>;
  const serverVersion = status.serverVersion ?? null;
  const one = (label: string, v: unknown): WorkerState => {
    const x = (v ?? {}) as {
      running?: boolean;
      lastSeen?: string | null;
      version?: string | null;
      outdated?: boolean;
      activity?: { kind?: string; title?: string | null } | null;
    };
    return {
      label,
      running: !!x.running,
      lastSeen: x.lastSeen ?? null,
      version: x.version ?? null,
      outdated: !!x.outdated,
      serverVersion,
      activity:
        x.running && x.activity?.kind === 'render'
          ? x.activity.title
            ? `Rendering ${x.activity.title}`
            : 'Rendering'
          : null,
    };
  };
  if ('render' in w || 'publish' in w)
    return [one('Render worker', w.render), one('Publish worker', w.publish)];
  return [one('Video worker', w)];
}

/** "Render worker 1.5.0 is older than the server 1.9.0." (or "reports no version"), for the badge and the Problems list. */
export function outdatedText(w: WorkerState): string {
  const server = w.serverVersion ?? 'unknown';
  return w.version
    ? `${w.label} ${w.version} is older than the server ${server}.`
    : `${w.label} reports no version (a build from before version reporting) and is older than the server ${server}.`;
}

/** Derived alerts: what needs the owner's eye, from the posts the page already has. */
export function videoAlerts(posts: VideoPost[], status: VideoStatus): string[] {
  const out: string[] = [];
  const mine = posts.filter((p) => p.status === 'approved');
  const slipped = mine.filter((p) => p.slippedAt && p.phase !== 'published').length;
  if (slipped)
    out.push(
      `${slipped} video${slipped === 1 ? '' : 's'} slipped to a later slot because ${slipped === 1 ? 'it was' : 'they were'} not rendered in time.`,
    );
  const waiting = mine.filter((p) =>
    [p.upload?.error, ...p.shares.map((s) => s.error)].some((e) =>
      /waiting for the video file/i.test(e ?? ''),
    ),
  ).length;
  if (waiting)
    out.push(
      `${waiting} video${waiting === 1 ? ' is' : 's are'} waiting for the rendered file to reach the publish worker.`,
    );
  const failed = mine.filter((p) => p.phase === 'failed').length;
  if (failed) out.push(`${failed} video${failed === 1 ? '' : 's'} failed: open the queue to retry.`);
  if (status.storage.usedBytes > status.storage.maxBytes * 0.9)
    out.push('The disk budget for rendered videos is almost full.');
  return out;
}

/** Always visible: are the workers up, the next slot per format, this week's room, and the alerts. */
export function StatusStrip({ status, posts }: { status: VideoStatus; posts: VideoPost[] }) {
  const workers = workerStates(status);
  const alerts = videoAlerts(posts, status);
  const cap = status.capacity;
  return (
    <section className="flex flex-col gap-2" aria-label="Video status" data-testid="video-strip">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
        <Badge tone={status.active ? 'success' : 'neutral'}>{status.active ? 'Active' : 'Not active'}</Badge>
        {workers.map((w) => (
          <span
            key={w.label}
            className="flex items-center gap-1.5"
            title={w.lastSeen ? `Last seen ${formatDateTime(w.lastSeen)}` : 'Never reported in'}
          >
            {w.label}
            {w.activity ? (
              <>
                <Badge tone="info">busy</Badge>
                <span
                  data-testid="strip-worker-activity"
                  className="max-w-[28ch] truncate"
                  title={w.activity}
                >
                  {w.activity}
                </span>
              </>
            ) : (
              <Badge tone={w.running ? 'success' : 'danger'}>{w.running ? 'online' : 'offline'}</Badge>
            )}
            {w.version && <span data-testid="strip-worker-version">v{w.version}</span>}
            {w.running && w.outdated && (
              // visible text, not a tooltip: a touch screen never shows a title
              <span className="flex items-center gap-1.5" data-testid="strip-worker-outdated">
                <Badge tone="warning">outdated</Badge>
                {!w.version && <span>no version</span>}
                {w.serverVersion && <span>(server v{w.serverVersion})</span>}
              </span>
            )}
          </span>
        ))}
        <span data-testid="strip-next">
          Next slot: video {status.nextSlot.long ? slotLabel(status.nextSlot.long) : 'none'}, Short{' '}
          {status.nextSlot.short ? slotLabel(status.nextSlot.short) : 'none'}
        </span>
        <span>
          Waiting: {cap.long.backlog} of {cap.long.backlogLimit} videos, {cap.short.backlog} of{' '}
          {cap.short.backlogLimit} Shorts
        </span>
      </div>
      {alerts.map((a) => (
        <Callout key={a} tone="warning" role="alert" data-testid="video-alert">
          {a}
        </Callout>
      ))}
    </section>
  );
}
