import {
  BOOTSTRAP_STEPS,
  BOOTSTRAP_WORDS,
  type BootstrapJobDto,
  type BootstrapStepDto,
  type BootstrapStepKey,
  type BootstrapStepState,
  devopsNameOr,
} from '@aom/shared';
import { Check, RefreshCw, TriangleAlert, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAskDevops, useRetryStep, useSkipStep } from '../../api/queries/bootstrap.ts';
import { Button, ButtonLink, cx, ErrorBox } from '../ui.tsx';
import { SetupQuestion, setupQuestionHeadingId, setupQuestionWords } from './SetupQuestion.tsx';

/** Focus may move to a new question only when the person is not typing or in a dialog. */
const mayMoveFocus = (): boolean => {
  const a = document.activeElement;
  if (!a || a === document.body) return true;
  if (a.closest('[role="dialog"],[role="alertdialog"]')) return false;
  return !['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName);
};

/** The five drawn looks of a line: empty (no data yet), waiting, running, failed and done (skipped is drawn as done). */
export type StepLook = 'empty' | 'waiting' | 'running' | 'failed' | 'done';

export const stepLook = (s?: BootstrapStepDto): StepLook =>
  !s ? 'empty' : s.state === 'skipped' ? 'done' : s.state;

/**
 * What changed between two reads of the job, as one sentence for screen readers
 * ("{title}: {state}", and the failure title for a failed line). Empty when nothing changed.
 */
export function stepChanges(
  prev: ReadonlyMap<BootstrapStepKey, BootstrapStepState>,
  steps: readonly BootstrapStepDto[],
): string {
  return steps
    .filter((s) => prev.has(s.key) && prev.get(s.key) !== s.state)
    .map((s) => {
      const line = `${s.title}: ${BOOTSTRAP_WORDS.stepState[s.state]}`;
      return s.state === 'failed' && s.error ? `${line}. ${s.error.title}` : line;
    })
    .join('. ');
}

const ring = 'block size-6 shrink-0 rounded-full';

function Marker({ look, muted }: { look: StepLook; muted: boolean }) {
  if (look === 'done')
    return (
      <span
        aria-hidden
        data-testid="bootstrap-marker"
        className={cx(
          ring,
          'grid place-items-center',
          muted ? 'bg-sunken text-muted' : 'bg-success-soft text-success',
        )}
      >
        <Check size={14} />
      </span>
    );
  if (look === 'failed')
    return (
      <span
        aria-hidden
        data-testid="bootstrap-marker"
        className={cx(ring, 'grid place-items-center bg-danger-soft text-danger')}
      >
        <X size={14} />
      </span>
    );
  if (look === 'running')
    return (
      <span
        aria-hidden
        data-testid="bootstrap-marker"
        className={cx(ring, 'animate-spin border-2 border-line border-t-brand motion-reduce:animate-none')}
      />
    );
  return (
    <span aria-hidden data-testid="bootstrap-marker" className={cx(ring, 'border border-line bg-surface')} />
  );
}

/**
 * The eight lines of np-06 and np-07 in job order: one row per step, with the failed row's callout and its
 * buttons below it. Without a job (still loading) every row is drawn empty.
 */
export function BootstrapStepList({
  job,
  answeredAbove,
}: {
  job?: BootstrapJobDto;
  answeredAbove?: ReadonlySet<string>;
}) {
  const jobId = job?.id ?? '';
  const retry = useRetryStep(jobId);
  const skip = useSkipStep(jobId);
  const askDevops = useAskDevops(jobId);
  const devops = devopsNameOr(job?.devopsName);
  const [announcement, setAnnouncement] = useState('');
  const seen = useRef<Map<BootstrapStepKey, BootstrapStepState> | null>(null);
  const seenQuestions = useRef<Set<string>>(new Set());
  const busy = retry.isPending || skip.isPending;
  // the questions of this job the person can answer here; one that "Before we start" shows is answered there
  const questions = new Map(
    (job?.questions ?? []).filter((q) => !answeredAbove?.has(q.id)).map((q) => [q.id, q] as const),
  );

  useEffect(() => {
    if (!job) return;
    const next = new Map(job.steps.map((s) => [s.key, s.state] as const));
    let said = seen.current ? stepChanges(seen.current, job.steps) : '';
    seen.current = next;
    // a new question: read it out and put the focus on it, wherever it shows (its row, or "Before we start")
    const shown = job.steps.flatMap((s) => s.questionIds ?? []);
    const fresh = (job.questions ?? []).find((q) => shown.includes(q.id) && !seenQuestions.current.has(q.id));
    seenQuestions.current = new Set(shown);
    if (fresh) {
      const title = setupQuestionWords(fresh, job).title;
      said = [said, BOOTSTRAP_WORDS.questionAnnounce(title)].filter(Boolean).join('. ');
      if (mayMoveFocus()) document.getElementById(setupQuestionHeadingId(fresh.id))?.focus();
    }
    if (said) setAnnouncement(said);
  }, [job]);

  const rows = BOOTSTRAP_STEPS.map((key) => ({ key, step: job?.steps.find((s) => s.key === key) }));
  return (
    <>
      <p className="sr-only" role="status" aria-live="polite" data-testid="bootstrap-live">
        {announcement}
      </p>
      <ol className="mt-3" data-testid="bootstrap-steps" aria-busy={job ? undefined : true}>
        {rows.map(({ key, step: s }) => {
          const look = stepLook(s);
          return (
            <li
              key={key}
              data-testid={`bootstrap-step-${key}`}
              data-state={!s ? 'empty' : s.notApplicable ? 'not-applicable' : s.state}
              data-look={look}
              className="flex items-start gap-3 border-t border-line py-3"
            >
              <Marker look={look} muted={s?.state === 'skipped'} />
              {!s ? (
                <div aria-hidden className="min-w-0 flex-1 space-y-2 pt-1">
                  <div className="h-3 w-40 rounded bg-sunken" />
                  <div className="h-2.5 w-56 rounded bg-sunken" />
                </div>
              ) : (
                <div className="min-w-0 flex-1">
                  <p className={look === 'waiting' ? 'text-muted' : 'font-medium text-fg'}>{s.title}</p>
                  <span className="sr-only">{BOOTSTRAP_WORDS.stepState[s.state]}</span>
                  {s.subtitle && (
                    <p className={cx('text-sm text-muted', s.mono && 'font-mono')}>{s.subtitle}</p>
                  )}
                  {s.note && <p className="text-sm text-muted">{s.note}</p>}
                  {(s.questionIds ?? []).map((id) => {
                    const q = questions.get(id);
                    return q && job ? <SetupQuestion key={id} item={q} job={job} stepKey={s.key} /> : null;
                  })}
                  {s.progress && (
                    <p
                      className="mt-1 flex items-center gap-2 text-sm"
                      role="status"
                      data-testid={`bootstrap-progress-${s.key}`}
                    >
                      <span
                        aria-hidden
                        className="block size-3 shrink-0 animate-spin rounded-full border-2 border-line border-t-brand motion-reduce:animate-none"
                      />
                      {s.progress}
                    </p>
                  )}
                  {s.without && s.without.length > 0 && (
                    <p className="text-sm text-muted" data-testid={`bootstrap-without-${s.key}`}>
                      {s.without.map((w) => BOOTSTRAP_WORDS.withoutTool(w)).join(', ')}
                    </p>
                  )}
                  {(s.questionIds ?? []).some((id) => questions.has(id) || answeredAbove?.has(id)) ? null : s
                      .needsYou?.kind === 'desk' && s.needsYou.deskItemId ? (
                    <div
                      className="mt-1 flex flex-wrap items-center gap-2"
                      data-testid={`bootstrap-waiting-${s.key}`}
                    >
                      <p className="min-w-0 break-words text-sm">
                        {s.needsYou.text ?? BOOTSTRAP_WORDS.waitingOnDesk(s.needsYou.count)}
                      </p>
                      <ButtonLink
                        to={`/desk/${s.needsYou.deskItemId}`}
                        variant="secondary"
                        size="sm"
                        data-testid={`bootstrap-desk-item-${s.key}`}
                      >
                        {BOOTSTRAP_WORDS.answerOnDesk}
                      </ButtonLink>
                    </div>
                  ) : (
                    s.needsYou?.kind === 'desk' && (
                      <p className="text-sm">
                        {BOOTSTRAP_WORDS.waitingOnDesk(s.needsYou.count)}{' '}
                        <ButtonLink to="/desk" variant="link">
                          {BOOTSTRAP_WORDS.openDesk}
                        </ButtonLink>
                      </p>
                    )
                  )}
                  {s.needsYou?.kind === 'computer_offline' && (
                    <p className="text-sm text-muted">{BOOTSTRAP_WORDS.offline(s.needsYou.computer)}</p>
                  )}
                  {s.state === 'failed' && s.error && (
                    <>
                      <div
                        className="mt-2 flex gap-2 rounded-card border border-danger-fill/40 bg-danger-soft p-3 text-danger-soft-fg"
                        data-testid="bootstrap-error"
                      >
                        <TriangleAlert size={16} aria-hidden className="mt-0.5 shrink-0" />
                        <div className="min-w-0">
                          <p className="font-semibold">{s.error.title}</p>
                          <p className="text-sm">{s.error.body}</p>
                          {s.error.output && (
                            <>
                              <p className="mt-2 break-words text-sm font-medium">{s.error.output.reason}</p>
                              {s.error.output.lines.length > 0 && (
                                <pre
                                  title={BOOTSTRAP_WORDS.failedStepOutput}
                                  data-testid="bootstrap-error-output"
                                  className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-xs"
                                >
                                  {s.error.output.lines.join('\n')}
                                </pre>
                              )}
                            </>
                          )}
                          {s.error.deskItemId && !questions.has(s.error.deskItemId) && (
                            <ButtonLink
                              to={`/desk/${s.error.deskItemId}`}
                              variant="secondary"
                              size="sm"
                              className="mt-2"
                              data-testid={`bootstrap-error-desk-item-${s.key}`}
                            >
                              {BOOTSTRAP_WORDS.answerOnDesk}
                            </ButtonLink>
                          )}
                        </div>
                      </div>
                      {s.error.deskItemId && job && questions.get(s.error.deskItemId) && (
                        <SetupQuestion item={questions.get(s.error.deskItemId)!} job={job} stepKey={s.key} />
                      )}
                      <div className="mt-3 flex flex-wrap gap-2">
                        {s.canRetry && (
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={busy}
                            onClick={() => retry.mutate(s.key)}
                            data-testid={`bootstrap-retry-${s.key}`}
                          >
                            <RefreshCw size={14} aria-hidden />{' '}
                            {s.error.code === 'tools_declined'
                              ? BOOTSTRAP_WORDS.askAgain
                              : BOOTSTRAP_WORDS.tryAgain}
                          </Button>
                        )}
                        {s.canSkip && (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() => skip.mutate(s.key)}
                            data-testid={`bootstrap-skip-${s.key}`}
                          >
                            {s.skipLabel}
                          </Button>
                        )}
                        {s.canAskDevops && (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy || askDevops.isPending}
                            onClick={() => askDevops.mutate(s.key)}
                            data-testid={`bootstrap-ask-devops-${s.key}`}
                          >
                            {BOOTSTRAP_WORDS.askDevops(devops)}
                          </Button>
                        )}
                      </div>
                    </>
                  )}
                  {s.devopsHelp && (
                    <p
                      role="status"
                      className="mt-2 text-sm text-muted"
                      data-testid={`bootstrap-devops-help-${s.key}`}
                      data-state={s.devopsHelp.state}
                    >
                      {s.devopsHelp.text}
                    </p>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {(retry.error || skip.error || askDevops.error) && (
        <ErrorBox error={retry.error ?? skip.error ?? askDevops.error} />
      )}
    </>
  );
}
