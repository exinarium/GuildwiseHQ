import type { FormSubmissionDto } from '@aom/shared';
import { useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { useFormSubmissions } from '../../api/queries/public-forms.ts';
import { ErrorBox, Spinner } from '../ui.tsx';

const LABEL: Record<string, string> = {
  complete: 'Received',
  failed: 'Failed, client can retry',
  receiving: 'In progress',
  storing: 'Saving',
  expired: 'Timed out',
};

/** The state of the removal of one file, as visible text (no tooltip: touch screens have no hover). */
export function cleanupSuffix(c: { state: string; error: string | null }): string {
  if (c.state === 'removed') return ' — removed';
  if (c.state === 'failed') return ` — could not be removed${c.error ? `: ${c.error}` : ''}`;
  return ` — waiting to be removed${c.error ? ` (${c.error})` : ''}`;
}

export function cleanupSummary(c: { pending: number; removed: number; failed: number }): string {
  const parts: string[] = [];
  if (c.removed) parts.push(`${c.removed} removed`);
  if (c.pending) parts.push(`${c.pending} waiting to be removed`);
  if (c.failed) parts.push(`${c.failed} could not be removed`);
  return `Uploaded files: ${parts.join(' · ')}`;
}

const START_CAUSE: Record<string, string> = {
  limit: 'the hourly limit was reached',
  setter_left: 'the member who set this may no longer start it',
  target_off: 'the journey, workflow or project is off',
  target_invalid: 'the journey or workflow needs fixing',
  failed: 'starting failed',
};

/** What a submission started ("When someone fills in this form"), as a link or a reason. */
export function SubmissionStart({ start }: { start: NonNullable<FormSubmissionDto['start']> }) {
  if (start.status === 'started' && start.instanceId)
    return (
      <p className="text-sm text-fg" data-testid="submission-start">
        Started:{' '}
        <Link className="underline" to={`/journeys/instances/${start.instanceId}`}>
          {start.recordName ?? 'the journey run'}
        </Link>
      </p>
    );
  if (start.status === 'started' && start.cardId)
    return (
      <p className="text-sm text-fg" data-testid="submission-start">
        Card{' '}
        <Link className="underline" to={`/cards/${start.cardRef ?? start.cardId}`}>
          {start.cardRef ?? start.cardId}
        </Link>
      </p>
    );
  const text =
    start.status === 'pending'
      ? 'Starting…'
      : start.status === 'discarded'
        ? 'Not started (discarded)'
        : `Waiting: ${START_CAUSE[start.cause ?? ''] ?? 'held'}`;
  return (
    <p className="text-sm text-fg" data-testid="submission-start">
      {text}
    </p>
  );
}

/** One submission. The one a link points at scrolls into view once and is marked (like a rule linked from a brief). */
function SubmissionRow({ s, linked }: { s: FormSubmissionDto; linked: boolean }) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (linked) ref.current?.scrollIntoView?.({ block: 'center' });
  }, [linked]);
  return (
    <li
      ref={ref}
      id={`submission-${s.id}`}
      data-linked={linked ? 'true' : undefined}
      aria-current={linked ? 'true' : undefined}
      className={`rounded-control border border-line p-3 ${linked ? 'bg-brand-soft ring-2 ring-brand' : ''}`}
      data-testid={`submission-${s.status}`}
    >
      <p className="text-base font-medium text-fg">
        {LABEL[s.status] ?? s.status} · {new Date(s.createdAt).toLocaleString()}
      </p>
      <p className="text-sm text-muted">
        Version {s.formVersion}
        {s.reference ? ` · ${s.reference}` : ''}
      </p>
      {s.start && <SubmissionStart start={s.start} />}
      {s.cleanup && (s.cleanup.pending > 0 || s.cleanup.removed > 0 || s.cleanup.failed > 0) && (
        <p className="text-sm text-fg" data-testid="submission-cleanup">
          {cleanupSummary(s.cleanup)}
        </p>
      )}
      {s.stored.length > 0 && (
        <ul className="mt-1 text-sm text-muted">
          {s.stored.map((p) => (
            <li key={`${p.label}-${p.path}`} className="break-all">
              {p.label}: {p.path}
              {p.cleanup && (
                <span data-testid={`stored-cleanup-${p.cleanup.state}`}>{cleanupSuffix(p.cleanup)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** What came in: status, time, the client reference and where it was stored. No answers: those are in the firm's storage. */
export function SubmissionsList({ formId, highlight }: { formId: string; highlight?: string }) {
  const q = useFormSubmissions(formId, highlight);
  return (
    <section aria-label="Submissions" data-testid="submissions" className="flex flex-col gap-3">
      <h3 className="text-lg font-semibold text-fg">Submissions</h3>
      <p className="text-sm text-muted">
        Answers and files are in your own storage. This list holds only status and where they were saved.
      </p>
      {q.isPending && <Spinner />}
      {q.error && <ErrorBox error={q.error} />}
      <ul className="flex flex-col gap-2">
        {q.data?.map((s) => (
          <SubmissionRow key={s.id} s={s} linked={s.id === highlight} />
        ))}
        {q.data?.length === 0 && <li className="text-sm text-muted">Nothing has been submitted yet.</li>}
      </ul>
    </section>
  );
}
