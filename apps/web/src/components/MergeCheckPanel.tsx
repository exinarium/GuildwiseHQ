import type { MergeCheckDetail, MergeCheckSuiteDto } from '@aom/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useMergeCheckLog } from '../api/queries/merge-check.ts';
import { useTick } from '../lib/useTick.ts';
import { mergeCheckLabel } from './MergeCheckBadge.tsx';
import { Badge, Panel } from './ui.tsx';

const TONE = {
  queued: 'neutral',
  running: 'info',
  landing: 'success',
  passed: 'success',
  failed: 'danger',
} as const;

function SuiteLog({ cardId, checkId, suite }: { cardId: string; checkId: string; suite: string }) {
  const [open, setOpen] = useState(false);
  const log = useMergeCheckLog(cardId, checkId, suite, open);
  return (
    <div>
      <button
        type="button"
        data-testid={`merge-check-show-log-${suite}`}
        className="text-xs text-brand-text underline"
        onClick={() => setOpen((o) => !o)}
      >
        {open ? 'Hide output' : 'Show output'}
      </button>
      {open && (
        <div className="mt-1">
          {log.isLoading && <p className="text-xs text-subtle">Loading…</p>}
          {log.isError && <p className="text-xs text-subtle">No stored output for this suite.</p>}
          {log.data && (
            <pre
              data-testid={`merge-check-log-${suite}`}
              className="max-h-80 overflow-auto rounded bg-sunken p-2 font-mono text-xs whitespace-pre-wrap"
            >
              {log.data.text}
            </pre>
          )}
          <p className="mt-1 text-xs text-subtle">The longer log is in the card's evidence message.</p>
        </div>
      )}
    </div>
  );
}

function Suite({ cardId, checkId, suite }: { cardId: string; checkId: string; suite: MergeCheckSuiteDto }) {
  return (
    <li data-testid={`merge-check-suite-${suite.name}`} className="space-y-1">
      <p>
        <span className="font-medium">{suite.name}</span>{' '}
        <Badge
          tone={suite.outcome === 'passed' ? 'success' : suite.outcome === 'failed' ? 'danger' : 'warning'}
        >
          {suite.outcome.replace('_', ' ')}
        </Badge>{' '}
        <span className="text-xs text-subtle">
          {suite.passed} passed · {suite.failed} failed · {suite.skipped} skipped
        </span>
        {suite.reason && <span className="block text-xs text-subtle">{suite.reason}</span>}
      </p>
      {suite.failing.length > 0 && (
        <ul className="space-y-1 pl-3">
          {suite.failing.map((t) => (
            <li key={t.label} data-testid="merge-check-failing-test" className="text-xs">
              <details>
                <summary className="cursor-pointer font-mono">
                  {t.label}
                  {t.base && ' · also fails without this card'}
                  {t.known && ` · known: ${t.known}`}
                  {t.flaky && ' · flaky'}
                </summary>
                {t.message && (
                  <pre className="mt-1 font-mono whitespace-pre-wrap text-subtle">{t.message}</pre>
                )}
              </details>
            </li>
          ))}
        </ul>
      )}
      {suite.hasLog && <SuiteLog cardId={cardId} checkId={checkId} suite={suite.name} />}
    </li>
  );
}

/** One merge check in full: state, commits, failing tests per suite, fix cards and the stored output. Read only. */
export function MergeCheckBody({ cardId, check }: { cardId: string; check: MergeCheckDetail }) {
  const now = useTick(30_000, check.state === 'running');
  return (
    <div className="space-y-2 text-sm" data-testid={`merge-check-${check.checkId}`}>
      <p>
        <Badge tone={check.state === 'queued' && check.paused ? 'warning' : TONE[check.state]}>
          {mergeCheckLabel(check, now)}
        </Badge>{' '}
        <span className="text-xs text-subtle">
          {check.repoName} {check.branch}
          {check.commit ? ` · tested ${check.commit.slice(0, 7)}` : ''}
          {check.mergeCommit ? ` · landed ${check.mergeCommit.slice(0, 7)}` : ''}
        </span>
      </p>
      {check.redWith.length > 0 && (
        <p className="text-xs" data-testid="merge-check-red-with">
          Red together with{' '}
          {check.redWith.map((c, i) => (
            <span key={c.id}>
              {i > 0 && ', '}
              <Link to={`/cards/${c.id}`} className="text-brand-text underline">
                {c.ref}
              </Link>
            </span>
          ))}
        </p>
      )}
      {check.paused && <p className="text-xs text-subtle">The queue waits: {check.paused}</p>}
      {check.note && <p className="text-xs text-subtle">{check.note}</p>}
      {check.suites.length > 0 && (
        <ul className="space-y-2">
          {check.suites.map((s) => (
            <Suite key={s.name} cardId={cardId} checkId={check.checkId} suite={s} />
          ))}
        </ul>
      )}
      {check.baseFailures.length > 0 && (
        <div data-testid="merge-check-base-failures" className="text-xs">
          <p className="font-medium">
            Also fail on {check.branch} without this card (not this card's fault):
          </p>
          <ul className="pl-3">
            {check.baseFailures.map((b) => (
              <li key={`${b.suite} ${b.label}`}>
                <span className="font-mono">
                  {b.suite}: {b.label}
                </span>
                {b.fixCard && (
                  <>
                    {' · fix: '}
                    <Link
                      to={`/cards/${b.fixCard.id}`}
                      data-testid={`merge-check-fix-${b.fixCard.ref}`}
                      className="text-brand-text underline"
                    >
                      {b.fixCard.ref}
                    </Link>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** The card's merge checks: the newest in full, older ones one line each. */
export function MergeCheckPanel({ cardId, checks }: { cardId: string; checks?: MergeCheckDetail[] }) {
  const now = useTick(30_000, false);
  if (!checks || checks.length === 0) return null;
  const [newest, ...older] = checks;
  return (
    <Panel title="Merge check" data-testid="merge-check-panel">
      {newest && <MergeCheckBody cardId={cardId} check={newest} />}
      {older.length > 0 && (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-subtle">Earlier merge checks ({older.length})</summary>
          <ul className="mt-1 space-y-1">
            {older.map((c) => (
              <li key={c.checkId}>
                <Link to={`?check=${c.checkId}`} className="text-brand-text underline">
                  {mergeCheckLabel(c, now, false)}
                </Link>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Panel>
  );
}

/** The check named by `?check=` at the top of the card page (the board's red row links here). */
export function MergeCheckShown({
  cardId,
  checkId,
  checks,
}: {
  cardId: string;
  checkId: string;
  checks?: MergeCheckDetail[];
}) {
  const check = checks?.find((c) => c.checkId === checkId);
  return (
    <section
      id="merge-check-shown"
      aria-label="The merge check"
      data-testid="merge-check-shown"
      className="my-3 rounded-card border border-accent bg-surface p-3 text-sm"
    >
      <h3 className="font-semibold">Merge check</h3>
      {check ? (
        <MergeCheckBody cardId={cardId} check={check} />
      ) : (
        <p className="text-subtle">This merge check is no longer shown on the card.</p>
      )}
    </section>
  );
}
