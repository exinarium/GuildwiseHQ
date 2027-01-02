import {
  BOOTSTRAP_WORDS,
  type BootstrapJobDto,
  type DeskItemDto,
  refusedToolText,
  type SetupNeedLine,
} from '@aom/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Check, CircleDashed, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { errorMessage } from '../../api/client.ts';
import { bootstrapKey } from '../../api/queries/bootstrap.ts';
import { useResolveDeskItem } from '../../api/queries/desk.ts';
import { SetupAnswerControls, setupAnswerKind } from '../desk/SetupAnswerControls.tsx';
import { Button, cx } from '../ui.tsx';
import { setupQuestionHeadingId } from './SetupQuestion.tsx';

const SETTLED = new Set<SetupNeedLine['state']>(['approved', 'refused', 'not_needed']);

/** The lines Approve all answers by itself: open routine questions (a passkey or computer-only line never). */
export function approveAllTargets(
  lines: readonly SetupNeedLine[],
  questions: readonly DeskItemDto[],
): DeskItemDto[] {
  return lines
    .filter((l) => l.state === 'question' && l.deskItemId)
    .map((l) => questions.find((q) => q.id === l.deskItemId))
    .filter((q): q is DeskItemDto => !!q && setupAnswerKind(q) === 'routine');
}

/**
 * Open questions that still need a passkey or the computer, in list order: Approve all leaves each to its own line,
 * whose own Approve opens the passkey sheet (or says what to open on the computer).
 */
export function personalQuestionIds(
  lines: readonly SetupNeedLine[],
  questions: readonly DeskItemDto[],
): string[] {
  return lines.flatMap((l) => {
    const q = l.state === 'question' ? questions.find((x) => x.id === l.deskItemId) : undefined;
    return q && setupAnswerKind(q) !== 'routine' ? [q.id] : [];
  });
}

export function personalLines(lines: readonly SetupNeedLine[], questions: readonly DeskItemDto[]): number {
  return personalQuestionIds(lines, questions).length;
}

/** Whether "Before we start" is shown: while a line still waits for the person or the setup. */
export function needsListShown(job: Pick<BootstrapJobDto, 'upFront' | 'state'>): boolean {
  const lines = job.upFront?.lines ?? [];
  return job.state !== 'done' && lines.length > 0 && lines.some((l) => !SETTLED.has(l.state));
}

function LineIcon({ state }: { state: SetupNeedLine['state'] }) {
  if (state === 'approved' || state === 'not_needed')
    return <Check size={16} aria-hidden className="mt-0.5 shrink-0 text-success" />;
  if (state === 'refused')
    return <TriangleAlert size={16} aria-hidden className="mt-0.5 shrink-0 text-warning" />;
  return <CircleDashed size={16} aria-hidden className="mt-0.5 shrink-0 text-muted" />;
}

const stateText = (l: SetupNeedLine): string | undefined =>
  l.state === 'approved'
    ? BOOTSTRAP_WORDS.lineApproved
    : l.state === 'not_needed'
      ? BOOTSTRAP_WORDS.lineNotNeeded
      : l.state === 'asking'
        ? BOOTSTRAP_WORDS.lineAsking
        : l.state === 'later'
          ? l.laterText
          : l.state === 'refused'
            ? (l.refusedText ?? BOOTSTRAP_WORDS.lineRefused)
            : undefined;

/**
 * "Before we start": every need the plan knows of (its tools, preparing the environment) in one list, each line
 * answerable on its own as soon as its question exists, and one Approve all for the routine ones. Approve all answers
 * each line through the same route as the line's own Approve; a passkey or computer-only line keeps its own step.
 */
export function SetupNeedsList({ job }: { job: BootstrapJobDto }) {
  const qc = useQueryClient();
  const resolve = useResolveDeskItem();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const lines = job.upFront?.lines ?? [];
  const questions = job.questions ?? [];
  if (!needsListShown(job)) return null;
  const targets = approveAllTargets(lines, questions);
  const personalIds = personalQuestionIds(lines, questions);
  const personal = personalIds.length;
  const approveAll = async () => {
    setRunning(true);
    setError(null);
    try {
      // one request per line, in order: the same answer as pressing each line's Approve
      for (const q of targets) await resolve.mutateAsync({ id: q.id, body: { resolution: 'approved' } });
      // then the passkey lines, one after another: the first one gets the focus, with its own Approve right below
      const next = personalIds[0];
      if (next) document.getElementById(setupQuestionHeadingId(next))?.focus();
    } catch (e) {
      setError(e);
    } finally {
      setRunning(false);
      void qc.invalidateQueries({ queryKey: bootstrapKey(job.id) });
    }
  };
  return (
    <section
      className="rounded-card border border-line bg-surface p-4"
      aria-labelledby="setup-needs-title"
      data-testid="setup-needs"
    >
      <h2 id="setup-needs-title" className="text-lg font-semibold">
        {BOOTSTRAP_WORDS.upFrontTitle}
      </h2>
      <p className="text-sm text-muted">{BOOTSTRAP_WORDS.upFrontLead(lines.length, job.computer)}</p>
      <ul className="mt-3">
        {lines.map((l) => {
          const q = l.state === 'question' ? questions.find((x) => x.id === l.deskItemId) : undefined;
          const text = stateText(l);
          return (
            <li
              key={l.key}
              data-testid={`setup-need-${l.key}`}
              data-state={l.state}
              className={cx(
                'flex flex-col gap-2 border-t border-line py-3 sm:flex-row sm:items-start',
                l.state === 'refused' && 'bg-warning-soft',
              )}
            >
              <div className="flex min-w-0 flex-1 gap-2">
                <LineIcon state={l.state} />
                <div className="min-w-0">
                  <p
                    id={q ? setupQuestionHeadingId(q.id) : undefined}
                    tabIndex={q ? -1 : undefined}
                    className={cx('font-medium', l.state === 'later' && 'text-muted')}
                  >
                    {l.label}
                  </p>
                  <p className="break-words text-sm text-muted">{l.why}</p>
                  {text && <p className="break-words text-sm">{text}</p>}
                </div>
              </div>
              {q && (
                <div className="sm:max-w-xs">
                  <SetupAnswerControls
                    item={q}
                    computer={l.computer}
                    refusedText={
                      l.family === 'environment'
                        ? BOOTSTRAP_WORDS.refusedEnvironment(l.computer)
                        : refusedToolText(l.label, job.toolsNeededBy)
                    }
                    onAnswered={() => void qc.invalidateQueries({ queryKey: bootstrapKey(job.id) })}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {targets.length > 0 && (
        <div className="mt-3 flex flex-col gap-2 border-t border-line pt-3">
          <Button
            variant="primary"
            className="w-full sm:w-auto sm:self-start"
            loading={running}
            onClick={() => void approveAll()}
            data-testid="setup-needs-approve-all"
          >
            {BOOTSTRAP_WORDS.approveAll(targets.length)}
          </Button>
          {personal > 0 && <p className="text-sm text-muted">{BOOTSTRAP_WORDS.passkeyMore(personal)}</p>}
        </div>
      )}
      {!!error && (
        <p className="mt-2 text-sm text-danger" role="alert">
          {errorMessage(error)}
        </p>
      )}
    </section>
  );
}

/** The Desk items "Before we start" answers itself: the step rows leave them out, so each shows once on the page. */
export function needsListItemIds(job: Pick<BootstrapJobDto, 'upFront' | 'state' | 'questions'>): Set<string> {
  if (!needsListShown(job)) return new Set();
  const open = new Set((job.questions ?? []).map((q) => q.id));
  return new Set(
    (job.upFront?.lines ?? [])
      .filter((l) => l.state === 'question' && l.deskItemId && open.has(l.deskItemId))
      .map((l) => l.deskItemId as string),
  );
}
