import { formatBytes, type GameUploadSummary, type PlanDraftDto } from '@aom/shared';
import { useDeleteGameUpload, useGameUpload } from '../../api/queries/game-uploads.ts';
import { Button, ErrorBox, PageSkeleton } from '../../components/ui.tsx';
import {
  G_ADD_MORE,
  G_FOUND,
  G_FROM,
  G_GAMES,
  G_GROUP_WORDS,
  G_LEFT_OUT,
  G_NEEDS_LOOK,
  G_NOTHING_FOUND,
  G_SAVES,
  G_START_OVER,
  G_SYSTEM_FILES,
} from './game-words.ts';
import { UploadStart } from './UploadStart.tsx';

const GROUP_ORDER = ['picture', 'sound', 'script', 'style', 'page', 'data', 'font', 'video'];

/** "3 pictures · 2 sounds · 1 script · 12.0 KB": zero groups are skipped. */
export function foundLine(s: GameUploadSummary): string {
  const parts = GROUP_ORDER.filter((g) => (s.totals.byGroup[g] ?? 0) > 0).map((g) => {
    const n = s.totals.byGroup[g] ?? 0;
    const [one, many] = G_GROUP_WORDS[g] ?? [g, g];
    return `${n} ${n === 1 ? one : many}`;
  });
  return [...parts, formatBytes(s.files.reduce((b, f) => b + f.size, 0))].join(' · ');
}

const fileName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/**
 * What needs a look and what was left out of an upload. `hideNoPage` drops the "no web page" notice, for uploads
 * that are only pictures and sounds by design.
 */
export function UploadNotices({
  summary: s,
  hideNoPage = false,
}: {
  summary: GameUploadSummary;
  hideNoPage?: boolean;
}) {
  const notices = hideNoPage ? s.notices.filter((n) => n.code !== 'no_page') : s.notices;
  const system = s.leftOut.filter((l) => l.system);
  const other = s.leftOut.filter((l) => !l.system);
  return (
    <>
      {notices.length > 0 && (
        <div
          className="flex flex-col gap-1 rounded-card border border-warning/40 bg-warning/5 p-4"
          data-testid="game-needs-look"
        >
          <h2 className="font-semibold text-fg">{G_NEEDS_LOOK}</h2>
          <ul className="list-disc pl-5 text-fg">
            {notices.map((n) => (
              <li key={`${n.code}-${n.sentence}`} className="break-all">
                {n.sentence}
              </li>
            ))}
          </ul>
        </div>
      )}

      {s.leftOut.length > 0 && (
        <details className="rounded-card border border-line p-4" data-testid="game-left-out">
          <summary className="cursor-pointer font-semibold text-fg">
            {G_LEFT_OUT} ({s.leftOut.length})
          </summary>
          <ul className="mt-2 flex flex-col gap-1 text-muted">
            {other.map((l) => (
              <li key={`${l.path}-${l.reason}`} className="break-all">
                {l.sentence}
              </li>
            ))}
            {system.length > 0 && (
              <li>
                {G_SYSTEM_FILES(system.length)}:{' '}
                <span className="break-all">{system.map((l) => l.path).join(', ')}</span>
              </li>
            )}
          </ul>
        </details>
      )}
    </>
  );
}

/** S3: what was found in the files, what needs a look, what was left out, and drafting the plan. Nothing is created. */
export function GameSummary({
  uploadId,
  draft,
  onAddMore,
  onStartOver,
  onDrafted,
}: {
  uploadId: string;
  draft: PlanDraftDto | null | undefined;
  onAddMore: () => void;
  onStartOver: () => void;
  onDrafted: () => void;
}) {
  const upload = useGameUpload(uploadId);
  const remove = useDeleteGameUpload();
  if (upload.isPending) return <PageSkeleton />;
  if (upload.isError) return <ErrorBox error={upload.error} onRetry={onStartOver} />;
  const s = upload.data.summary;
  const game = s.games[0];
  return (
    <section className="flex flex-col gap-4" data-testid="game-summary">
      <div className="flex flex-col gap-1 rounded-card border border-line p-4" data-testid="game-title">
        {s.games.length > 1 ? (
          <>
            <h1 className="text-2xl font-semibold text-fg">{G_GAMES(s.games.length)}</h1>
            <ul className="text-muted">
              {s.games.map((g) => (
                <li key={g.page} className="break-all">
                  {g.title ?? fileName(g.page)} ({G_FROM(g.page)})
                </li>
              ))}
            </ul>
          </>
        ) : game ? (
          <>
            <h1 className="break-all text-2xl font-semibold text-fg">{game.title ?? fileName(game.page)}</h1>
            <p className="break-all text-muted">{G_FROM(game.page)}</p>
          </>
        ) : null}
      </div>

      <div className="flex flex-col gap-1 rounded-card border border-line p-4" data-testid="game-found">
        <h2 className="font-semibold text-fg">{G_FOUND}</h2>
        <p className="text-fg">{s.files.length > 0 ? foundLine(s) : G_NOTHING_FOUND}</p>
        {s.saves && <p className="text-muted">{G_SAVES}</p>}
      </div>

      <UploadNotices summary={s} />

      <UploadStart uploadId={uploadId} summary={s} draft={draft} onDrafted={onDrafted} />

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button variant="secondary" onClick={onAddMore} data-testid="game-add-more">
          {G_ADD_MORE}
        </Button>
        <Button
          variant="ghost"
          loading={remove.isPending}
          onClick={() => remove.mutate(uploadId, { onSuccess: onStartOver })}
          data-testid="game-start-over"
        >
          {G_START_OVER}
        </Button>
      </div>
    </section>
  );
}
