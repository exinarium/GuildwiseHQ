import { Link } from 'react-router';

/** The Desk subkind of "<Env> is blocked: CI fails in …" (the server's `CI_BLOCKED_SUBKIND`). */
export const CI_BLOCKED_SUBKIND = 'ci_blocked';

interface CiBlockedJob {
  name: string;
  status: string;
  summary: string;
  failingStep: { name: string; command: string } | null;
  logTail: string[];
}
interface CiBlockedRepo {
  repoName: string;
  commit: string;
  state: string;
  link: string;
  jobs: CiBlockedJob[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

interface CiFixCard {
  ref: string;
  title: string;
  status: string;
}

/** The open fix cards the server recommends (none: the block shows no recommendation). */
function fixCardsOf(data: Record<string, unknown>): CiFixCard[] {
  const raw = Array.isArray(data.fixCards) ? (data.fixCards as Array<Record<string, unknown>>) : [];
  return raw
    .map((c) => ({ ref: str(c.ref), title: str(c.title), status: str(c.status) }))
    .filter((c) => c.ref);
}

function reposOf(data: Record<string, unknown>): CiBlockedRepo[] {
  const raw = Array.isArray(data.repos) ? (data.repos as Array<Record<string, unknown>>) : [];
  return raw.map((r) => ({
    repoName: str(r.repoName),
    commit: str(r.commit),
    state: str(r.state),
    link: str(r.link),
    jobs: (Array.isArray(r.jobs) ? (r.jobs as Array<Record<string, unknown>>) : []).map((j) => {
      const step = j.failingStep as { name?: unknown; command?: unknown } | null | undefined;
      return {
        name: str(j.name),
        status: str(j.status),
        summary: str(j.summary),
        failingStep: step ? { name: str(step.name), command: str(step.command) } : null,
        logTail: Array.isArray(j.logTail) ? (j.logTail as unknown[]).map(str) : [],
      };
    }),
  }));
}

/**
 * "<Env> is blocked: CI fails in …": each failing repository with its commit, its failing jobs (the failing step, the
 * command and the end of the log, masked by the server) and a link to its CI checks on the Environments page.
 */
export function CiBlockedBlock({ data }: { data: Record<string, unknown> }) {
  const repos = reposOf(data);
  const fixCards = fixCardsOf(data);
  if (!repos.length) return null;
  return (
    <div className="mt-3 space-y-3" data-testid="desk-ci-blocked">
      {fixCards.length > 0 && (
        <p className="text-sm text-fg" data-testid="desk-ci-fix-recommendation">
          <span className="font-medium">Recommended:</span> work on the open fix{' '}
          {fixCards.length === 1 ? 'card' : 'cards'}{' '}
          {fixCards.map((c, i) => (
            <span key={c.ref}>
              {i > 0 && ', '}
              <Link
                to={`/cards/${c.ref}`}
                className="text-brand-text underline"
                data-testid="desk-ci-fix-recommended"
              >
                {c.ref}
              </Link>
              {c.title && ` "${c.title}"`}
              {c.status && ` (${c.status.replaceAll('_', ' ')})`}
            </span>
          ))}
          .
        </p>
      )}
      {repos.map((r) => (
        <section
          key={`${r.repoName}:${r.commit}`}
          className="rounded-card border border-line p-3"
          data-testid="desk-ci-repo"
        >
          <h3 className="font-medium text-fg">
            {r.repoName} <span className="tnum font-mono text-sm text-muted">{r.commit.slice(0, 7)}</span>
          </h3>
          {r.jobs.length === 0 && (
            <p className="mt-1 text-sm text-muted">
              {r.state === 'error' || r.state === 'refused'
                ? 'CI could not run on this commit.'
                : 'CI fails on this commit.'}
            </p>
          )}
          {r.jobs.map((j) => (
            <div key={j.name} className="mt-2 text-sm" data-testid="desk-ci-job">
              <p className="text-fg">
                <span className="font-medium">{j.name}</span>: {j.summary || j.status}
              </p>
              {j.failingStep && (
                <p className="text-muted">
                  Failing step: {j.failingStep.name}:{' '}
                  <code className="font-mono">{j.failingStep.command}</code>
                </p>
              )}
              {j.logTail.length > 0 && (
                <pre className="mt-1 max-h-48 overflow-auto rounded-control bg-surface-2 p-2 font-mono text-xs whitespace-pre-wrap">
                  {j.logTail.join('\n')}
                </pre>
              )}
            </div>
          ))}
          {r.link && (
            <p className="mt-2 text-sm">
              <Link to={r.link} className="text-brand-text underline" data-testid="desk-ci-link">
                Open the CI checks of {r.repoName}
              </Link>
            </p>
          )}
        </section>
      ))}
    </div>
  );
}
