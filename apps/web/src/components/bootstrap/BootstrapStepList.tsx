import { BOOTSTRAP_WORDS, type BootstrapJobDto, type BootstrapStepDto } from '@aom/shared';
import { AlertCircle, Check, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { useAskAtlas, useRetryStep, useSkipStep } from '../../api/queries/bootstrap.ts';
import { Button, ButtonLink, cx, ErrorBox } from '../ui.tsx';

const marker = (s: BootstrapStepDto) =>
  s.state === 'done' || s.state === 'skipped' ? (
    <Check size={16} aria-hidden className={s.state === 'done' ? 'text-success' : 'text-muted'} />
  ) : s.state === 'failed' ? (
    <AlertCircle size={16} aria-hidden className="text-danger" />
  ) : (
    <span
      aria-hidden
      className={cx(
        'block h-3 w-3 rounded-full border',
        s.state === 'running' ? 'border-brand bg-brand' : 'border-line',
      )}
    />
  );

/** The eight lines of np-06 and np-07: one row per step, with the failed row's callout and its buttons. */
export function BootstrapStepList({ job }: { job: BootstrapJobDto }) {
  const retry = useRetryStep(job.id);
  const skip = useSkipStep(job.id);
  const atlas = useAskAtlas(job.id);
  const [toast, setToast] = useState(false);
  const busy = retry.isPending || skip.isPending;
  return (
    <>
      <ol className="flex flex-col gap-2" data-testid="bootstrap-steps">
        {job.steps.map((s) => (
          <li
            key={s.key}
            data-testid={`bootstrap-step-${s.key}`}
            data-state={s.notApplicable ? 'not-applicable' : s.state}
            className={cx(
              'flex items-start gap-3 rounded-card border border-line p-3',
              s.state === 'waiting' && 'text-muted',
              s.state === 'failed' && 'border-danger',
            )}
          >
            <span className="mt-1">{marker(s)}</span>
            <div className="min-w-0 flex-1">
              <p
                className={cx(
                  s.state === 'running' && 'font-semibold',
                  s.state === 'failed' && 'font-semibold',
                )}
              >
                {s.title}
              </p>
              {s.subtitle && <p className={cx('text-sm text-muted', s.mono && 'font-mono')}>{s.subtitle}</p>}
              {s.note && <p className="text-sm text-muted">{s.note}</p>}
              {s.needsYou?.kind === 'desk' && (
                <p className="text-sm">
                  {BOOTSTRAP_WORDS.waitingOnDesk(s.needsYou.count)}{' '}
                  <ButtonLink to="/desk" variant="link">
                    {BOOTSTRAP_WORDS.openDesk}
                  </ButtonLink>
                </p>
              )}
              {s.needsYou?.kind === 'computer_offline' && (
                <p className="text-sm text-muted">{BOOTSTRAP_WORDS.offline(s.needsYou.computer)}</p>
              )}
              {s.state === 'failed' && s.error && (
                <div
                  role="alert"
                  className="mt-2 rounded-card border border-danger p-3"
                  data-testid="bootstrap-error"
                >
                  <p className="font-semibold">{s.error.title}</p>
                  <p className="text-sm">{s.error.body}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busy}
                      onClick={() => retry.mutate(s.key)}
                      data-testid={`bootstrap-retry-${s.key}`}
                    >
                      <RefreshCw size={14} aria-hidden /> {BOOTSTRAP_WORDS.tryAgain}
                    </Button>
                    {s.canSkip && (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => skip.mutate(s.key)}
                        data-testid={`bootstrap-skip-${s.key}`}
                      >
                        {s.skipLabel}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => atlas.mutate(s.key, { onSuccess: () => setToast(true) })}
                    >
                      {BOOTSTRAP_WORDS.askAtlas}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
      {toast && (
        <p role="status" className="text-sm text-muted" data-testid="bootstrap-atlas-toast">
          {BOOTSTRAP_WORDS.askAtlasToast}
        </p>
      )}
      {(retry.error || skip.error || atlas.error) && (
        <ErrorBox error={retry.error ?? skip.error ?? atlas.error} />
      )}
    </>
  );
}
