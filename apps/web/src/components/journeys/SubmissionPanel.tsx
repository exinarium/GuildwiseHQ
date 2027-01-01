import type { SubmissionViewDto, SubmissionViewFile } from '@aom/shared';
import { lazy, Suspense, useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { gateSubmissionFileUrl, useGateSubmission } from '../../api/queries/journeys.ts';
import { Badge, Button } from '../ui.tsx';

const PdfView = lazy(() => import('./PdfView.tsx'));

export const OFFLINE_TEXT =
  "The computer that keeps this firm's files is off. The files can be opened when it is back on.";
export const REFUSED_TEXT = 'You cannot see this submission.';

const UNAVAILABLE_TEXT: Record<
  Extract<SubmissionViewDto['answers'], { state: 'unavailable' }>['reason'],
  string
> = {
  runner_offline: OFFLINE_TEXT,
  too_old:
    'The Guildwise app on the computer that keeps the files is too old to open them: it needs an update.',
  timeout: "The computer that keeps this firm's files did not answer in time. Try again later.",
  changed: "The answers were changed in the firm's storage after they were sent, so they are not shown here.",
  failed: "The answers could not be read from the firm's storage.",
};

function size(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

const answerText = (v: string | number | string[] | null): string =>
  v === null ? '—' : Array.isArray(v) ? v.join(', ') : String(v);

/** One file: its name (or the field), type, size, virus check, and View (PDF, image) or Download. */
function FileRow({ waitId, f, online }: { waitId: string; f: SubmissionViewFile; online: boolean }) {
  const [open, setOpen] = useState(false);
  const isPdf = f.contentType === 'application/pdf';
  const isImage = f.contentType.startsWith('image/');
  return (
    <li className="flex flex-col gap-2 border-t border-border py-2" data-testid="submission-file">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{f.name ?? `File for ${f.label}`}</span>
        <span className="text-muted">
          {f.label} · {f.contentType} · {size(f.size)}
        </span>
        {f.scan === 'clean' ? (
          <Badge tone="success">Checked for viruses</Badge>
        ) : (
          <Badge tone="warning">Not checked for viruses</Badge>
        )}
      </div>
      {online && (
        <div className="flex flex-wrap gap-2">
          {f.viewable && (isPdf || isImage) && (
            <Button variant="secondary" data-testid="submission-file-view" onClick={() => setOpen((o) => !o)}>
              {open ? 'Hide' : 'View'}
            </Button>
          )}
          {f.downloadable ? (
            <a
              className="text-sm font-medium text-brand-text underline"
              href={gateSubmissionFileUrl(waitId, f.fileId, 'download')}
              download
              data-testid="submission-file-download"
            >
              Download
            </a>
          ) : (
            <span className="text-sm text-muted">
              This file is too large to open here. It is in the firm's storage.
            </span>
          )}
          {!f.viewable && f.downloadable && (isPdf || isImage) && (
            <span className="text-sm text-muted">
              This file is too large to show here. Download it instead.
            </span>
          )}
        </div>
      )}
      {open && isImage && (
        <img
          src={gateSubmissionFileUrl(waitId, f.fileId, 'view')}
          alt={f.label}
          className="max-h-[70vh] max-w-full self-start"
          data-testid="submission-image"
        />
      )}
      {open && isPdf && (
        <Suspense fallback={<p className="text-sm text-muted">Opening the PDF…</p>}>
          <PdfView url={gateSubmissionFileUrl(waitId, f.fileId, 'view')} />
        </Suspense>
      )}
    </li>
  );
}

/**
 * The form submission that started the run, next to the gate decision: the answers as plain text and the files. It never
 * blocks the decision: the Approve and Reject buttons stay usable whatever happens here. Nothing here scores or ranks.
 */
export function SubmissionPanel({ waitId }: { waitId: string }) {
  const q = useGateSubmission(waitId);
  if (q.isPending) return <p className="text-sm text-muted">Loading the submission…</p>;
  if (q.isError) {
    const e = q.error;
    // The same answer for "no form started this run" and "not yours" (by design): nothing to show then.
    if (e instanceof ApiError && e.status === 404 && e.code === 'not_found') return null;
    return (
      <p className="text-sm text-muted" data-testid="submission-refused">
        {e instanceof ApiError && e.status === 404 ? e.message : REFUSED_TEXT}
      </p>
    );
  }
  const s = q.data;
  // Anything that is not a submission view (an older server, a proxy page) shows nothing: the decision never depends on it.
  if (!s || typeof s !== 'object' || !s.storage || !s.answers || !Array.isArray(s.files)) return null;
  return (
    <section className="flex flex-col gap-2 rounded border border-border p-3" data-testid="submission-panel">
      <h3 className="text-sm font-semibold">
        The form that started this run{s.formTitle ? `: ${s.formTitle}` : ''}
      </h3>
      <p className="text-xs text-muted">
        Sent {new Date(s.submittedAt).toLocaleString()}. Everything below was written by the sender.
      </p>
      {!s.storage.online && (
        <p className="text-sm" role="status" data-testid="submission-offline">
          {OFFLINE_TEXT}
        </p>
      )}
      {s.answers.state === 'ok' ? (
        <dl
          className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3 gap-y-1 text-sm"
          data-testid="submission-answers"
        >
          {s.answers.items.map((a) => (
            <div key={a.fieldId} className="contents">
              <dt className="text-muted">{a.label}</dt>
              <dd className="whitespace-pre-wrap break-words">{answerText(a.value)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        s.storage.online && (
          <p className="text-sm" data-testid="submission-answers-unavailable">
            {UNAVAILABLE_TEXT[s.answers.reason]}
          </p>
        )
      )}
      {s.files.length > 0 && (
        <ul className="flex flex-col" data-testid="submission-files">
          {s.files.map((f) => (
            <FileRow key={f.fileId} waitId={waitId} f={f} online={s.storage.online} />
          ))}
        </ul>
      )}
    </section>
  );
}
