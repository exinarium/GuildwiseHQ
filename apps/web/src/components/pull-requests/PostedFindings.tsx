import { useId, useState } from 'react';
import { usePostedFindings } from '../../api/queries/pr-reviews.ts';
import { Badge, ErrorBox } from '../ui.tsx';
import { FindingMark } from './FindingMark.tsx';
import { FINDING_KIND_LABEL, groupFindings } from './finding-groups.ts';

const SEVERITY_LABEL = { high: 'High', medium: 'Medium', low: 'Low' } as const;

/** The findings posted to a pull request, with the owner's mark on each. Collapsed; the first open loads them. */
export function PostedFindings({
  prReviewId,
  projectId,
  count,
  unmarked,
}: {
  prReviewId: string;
  projectId?: string;
  count: number;
  unmarked: number;
}) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  const panel = useId();
  const q = usePostedFindings(prReviewId, asked);
  const canMarkAny = q.data?.findings.some((f) => f.canMark) ?? true;
  return (
    <div className="mt-1">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => {
          setAsked(true);
          setOpen((o) => !o);
        }}
        className="inline-flex min-h-11 items-center text-brand-text underline"
        data-testid={`posted-toggle-${prReviewId}`}
      >
        {open
          ? 'Hide posted findings'
          : `Show ${count} posted finding${count === 1 ? '' : 's'}${unmarked > 0 && canMarkAny ? ` (${unmarked} to mark)` : ''}`}
      </button>
      <div id={panel} hidden={!open}>
        {open &&
          (q.isPending ? (
            <p role="status">Loading the posted findings…</p>
          ) : q.isError ? (
            <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
          ) : (
            <div className="space-y-3" aria-label="Posted findings" role="group">
              {groupFindings(q.data.findings).map((g) => (
                <section
                  key={g.key}
                  aria-labelledby={`${panel}-${g.key}`}
                  data-testid={`posted-group-${g.key}`}
                >
                  <h4 id={`${panel}-${g.key}`} className="font-medium text-fg">
                    {g.title} ({g.findings.length})
                  </h4>
                  <ul className="space-y-2" aria-label={g.title}>
                    {g.findings.map((f) => (
                      <li
                        key={f.id}
                        className="rounded-control border border-border p-2 text-fg"
                        data-testid={`posted-finding-${f.id}`}
                      >
                        <p className="break-words font-medium">
                          {f.status === 'fixed' ? (
                            <>
                              <Badge tone="green">Fixed</Badge>{' '}
                              <s>{`[${SEVERITY_LABEL[f.severity]}] ${f.title}`}</s>
                            </>
                          ) : (
                            `[${SEVERITY_LABEL[f.severity]}] ${f.title}`
                          )}
                        </p>
                        {f.secondOpinion && f.status !== 'fixed' && f.secondOpinionReason && (
                          <p className="break-words" data-testid={`second-look-reason-${f.id}`}>
                            Why: {f.secondOpinionReason}
                          </p>
                        )}
                        <p className="break-words text-muted">
                          {f.path}
                          {f.line != null ? `:${f.line}` : ''}
                          {g.key === 'second_look' || g.key === 'fixed'
                            ? ` · ${FINDING_KIND_LABEL[f.kind ?? 'defect']}`
                            : ''}
                        </p>
                        {f.status === 'fixed' && f.fixedNote && (
                          <p className="break-words" data-testid={`fixed-note-${f.id}`}>
                            {f.fixedNote}
                          </p>
                        )}
                        <p className="whitespace-pre-wrap break-words text-muted">{f.body}</p>
                        <FindingMark finding={f} projectId={projectId} />
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          ))}
      </div>
    </div>
  );
}
