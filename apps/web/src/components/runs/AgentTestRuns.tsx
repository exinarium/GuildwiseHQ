import { type AgentTestRunDto, type AgentTestRunStatus, testRunDuration } from '@aom/shared';
import { attachmentUrl } from '../../api/queries/attachments.ts';
import { formatDateTime } from '../../lib/time.ts';
import { Badge, Panel } from '../ui.tsx';

const TONE: Record<AgentTestRunStatus, 'green' | 'red' | 'amber' | 'neutral'> = {
  queued: 'neutral',
  running: 'amber',
  passed: 'green',
  failed: 'red',
  conflict: 'red',
  no_verdict: 'amber',
  error: 'neutral',
  cancelled: 'neutral',
};

const LABEL: Record<AgentTestRunStatus, string> = {
  queued: 'queued',
  running: 'running',
  passed: 'passed',
  failed: 'failed',
  conflict: 'merge conflict',
  no_verdict: 'no verdict',
  error: 'not run',
  cancelled: 'cancelled',
};

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : '?');

/**
 * Named test files agents ran for this card through the test service (`aom test run`): proof on the card. Newest first:
 * state, files, who asked, per suite the outcome, counts and failing tests, what was tested and the log.
 */
export function AgentTestRuns({
  cardId,
  runs,
}: {
  cardId: string;
  runs: readonly AgentTestRunDto[] | undefined;
}) {
  if (!runs || runs.length === 0) return null;
  return (
    <Panel title="Test runs">
      <ul data-testid="agent-test-runs" className="flex flex-col gap-3 text-sm">
        {runs.map((r) => (
          <li
            key={r.runId}
            data-testid="agent-test-run"
            data-status={r.status}
            className="border-t border-line pt-2"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={TONE[r.status]}>
                {LABEL[r.status]}
                {r.status === 'queued' && r.place != null ? ` (place ${r.place + 1})` : ''}
              </Badge>
              <span className="font-mono text-xs">{r.files.join(', ')}</span>
              <span className="text-xs text-subtle">
                {r.agentName ? `by ${r.agentName}${r.role ? ` (${r.role})` : ''}, ` : ''}
                {formatDateTime(r.requestedAt)}
                {r.durationMs != null ? `, ran ${testRunDuration(r.durationMs)}` : ''}
              </span>
            </div>
            {r.reason && <p className="mt-1 text-xs text-muted">{r.reason}</p>}
            {r.conflict && (
              <p className="mt-1 text-xs text-muted">
                Does not merge cleanly onto the working branch: {r.conflict.files.join(', ')}
              </p>
            )}
            {r.suites.map((s) => (
              <div key={s.name} className="mt-1" data-testid="agent-test-run-suite">
                <span className="font-medium text-fg">{s.name}</span>{' '}
                <span className="text-xs text-muted">
                  {s.outcome.replace(/_/g, ' ')}, {s.passed} passed / {s.failed} failed / {s.skipped} skipped,{' '}
                  {testRunDuration(s.durationMs)}
                  {s.reason ? ` (${s.reason})` : ''}
                </span>
                {r.logAttachmentIds[s.name] && (
                  <a
                    className="ml-2 text-xs underline"
                    href={attachmentUrl(cardId, r.logAttachmentIds[s.name] as string)}
                    data-testid="agent-test-run-log"
                  >
                    log
                  </a>
                )}
                {s.failing.length > 0 && (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-xs">{s.failing.length} failing</summary>
                    <ul className="list-disc pl-4 text-xs text-muted">
                      {s.failing.map((f) => (
                        <li key={`${f.file}>${f.name}`}>
                          {f.file}
                          {f.name ? ` > ${f.name}` : ''}
                          {f.message ? `: ${f.message.split('\n')[0]}` : ''}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            ))}
            {r.tested && (
              <p className="mt-1 text-xs text-subtle" data-testid="agent-test-run-tested">
                Tested: working branch <code>{short(r.tested.base)}</code>
                {r.tested.merges[0] ? (
                  <>
                    {' '}
                    + card <code>{short(r.tested.merges[0].commit)}</code>
                  </>
                ) : null}{' '}
                (merge <code>{short(r.tested.commit)}</code>), in the sealed private space for tests
              </p>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}
