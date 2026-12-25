import {
  type DeskHistoryEntry,
  deskDeviceLabel,
  viaAdaLine,
  viaAdaMessageLink,
  WATCH_WORDS,
} from '@aom/shared';
import { Check, X } from 'lucide-react';
import { Link } from 'react-router';
import { useDeskHistory } from '../../api/queries/desk.ts';
import { Button, EmptyState, ErrorBox, PageHeader, Panel, Skeleton } from '../../components/ui.tsx';
import { formatDateTime } from '../../lib/time.ts';
import { RestoreButton } from '../Desk.tsx';
import { DECISION_WORDS, DESK_WORDS } from './words.ts';

/** Who asked: the agent, the colleague, or Guildwise itself. */
const askerOf = (e: DeskHistoryEntry): string =>
  e.askedBy.agentName ?? e.askedBy.userName ?? DESK_WORDS.systemAsker;

/** The history line: the decision (or the answer), who decided, when, and on which device. */
export function historyLine(e: DeskHistoryEntry): string[] {
  const decision = e.decision === 'answered' ? (e.answer ?? '') : DECISION_WORDS[e.decision];
  return [decision, e.decidedBy.name ?? '', formatDateTime(e.decidedAt)].filter(Boolean);
}

function HistoryEntry({ entry: e }: { entry: DeskHistoryEntry }) {
  const negative = e.decision === 'rejected' || e.decision === 'dismissed';
  const Icon = negative ? X : Check;
  return (
    <li data-testid={`desk-history-${e.id}`}>
      <Panel padding="compact">
        <div className="flex items-start gap-3">
          <Icon aria-hidden="true" className="mt-1 size-4 shrink-0 text-muted" />
          <div className="min-w-0 flex-1">
            <p className="text-base font-medium text-fg">{e.title}</p>
            <p className="text-xs text-subtle">
              {askerOf(e)}
              {e.project ? ` · ${e.project.key}` : ''}
            </p>
            <p className="mt-1 flex flex-wrap gap-x-1.5 text-sm text-muted">
              {historyLine(e).map((part, i) => (
                <span key={part}>
                  {i > 0 && '· '}
                  {part}
                </span>
              ))}
              {e.decidedBy.kind === 'user' && (
                <span data-testid="desk-history-device">· {deskDeviceLabel(e.device)}</span>
              )}
            </p>
            {e.viaAda && (
              <p className="mt-1 text-sm text-muted" data-testid="desk-history-via-ada">
                {viaAdaLine(e.decidedBy.name ?? DESK_WORDS.ownerFallback, e.viaAda.words)}{' '}
                <Link className="underline" to={viaAdaMessageLink(e.viaAda)}>
                  {DESK_WORDS.viaAdaMessage}
                </Link>
              </p>
            )}
            {e.viaWatch && (
              <p className="mt-1 text-sm text-muted" data-testid="desk-history-via-watch">
                {WATCH_WORDS.fromWatchLine(e.decidedBy.name ?? DESK_WORDS.ownerFallback, e.viaWatch.words)}{' '}
                {DESK_WORDS.fromWatch(e.viaWatch.deviceLabel)}
              </p>
            )}
            {e.restorable && <RestoreButton item={e} />}
          </div>
        </div>
      </Panel>
    </li>
  );
}

/** "What you decided": every closed item you could act on, newest first, with the device it was decided on. */
export function DeskHistory() {
  const history = useDeskHistory();
  const entries = history.data?.pages.flatMap((p) => p.entries) ?? [];
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title={DESK_WORDS.historyTitle} />
      {history.isPending ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading...</span>
          <div aria-hidden="true" className="space-y-3">
            {['a', 'b', 'c'].map((k) => (
              <Skeleton key={k} className="h-16 rounded-card" />
            ))}
          </div>
        </div>
      ) : history.error ? (
        <ErrorBox error={history.error} onRetry={() => history.refetch()} />
      ) : entries.length === 0 ? (
        <EmptyState
          data-testid="desk-history-empty"
          icon={Check}
          tone="neutral"
          title={DESK_WORDS.historyEmpty}
        />
      ) : (
        <ul data-testid="desk-history" className="flex flex-col gap-2">
          {entries.map((e) => (
            <HistoryEntry key={e.id} entry={e} />
          ))}
        </ul>
      )}
      {history.hasNextPage && (
        <Button
          className="mt-4"
          data-testid="desk-history-more"
          disabled={history.isFetchingNextPage}
          onClick={() => history.fetchNextPage()}
        >
          {DESK_WORDS.showMore}
        </Button>
      )}
    </div>
  );
}
