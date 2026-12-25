import type { KnownEnvFailure, PostMergeRepo, PostMergeRepoImage, ProjectDetailResponse } from '@aom/shared';
import { useState } from 'react';
import {
  usePostMergeRuns,
  useSetPostMergeKnownFailures,
  useSetPostMergeUnits,
} from '../api/queries/projects.ts';
import { Badge, ErrorBox, Panel } from './ui.tsx';

/** One repository's latest post-merge result: green, red with the failing tests, could not run, or not run yet. */
export function PostMergeRepoLine({ repo }: { repo: PostMergeRepo }) {
  const l = repo.latest;
  const testId = `post-merge-repo-${repo.repoName}`;
  return (
    <li className="py-2 text-sm" data-testid={testId}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg">{repo.repoName}</span>
        <span className="text-subtle">{repo.branch}</span>
        {!l && (
          <Badge tone="neutral">
            <span data-testid={`${testId}-verdict`}>Not run yet</span>
          </Badge>
        )}
        {l?.verdict === 'passed' && (
          <Badge tone="success">
            <span data-testid={`${testId}-verdict`}>Green</span>
          </Badge>
        )}
        {l?.verdict === 'passed' && l.suites.some((s) => s.known > 0) && (
          <span className="text-muted" data-testid={`${testId}-known`}>
            apart from {l.suites.reduce((n, s) => n + s.known, 0)} known failure
            {l.suites.reduce((n, s) => n + s.known, 0) === 1 ? '' : 's'}
          </span>
        )}
        {l?.verdict === 'failed' && (
          <Badge tone="danger">
            <span data-testid={`${testId}-verdict`}>Red</span>
          </Badge>
        )}
        {l?.verdict === 'could_not_run' && (
          <Badge tone="warning">
            <span data-testid={`${testId}-verdict`}>Could not run</span>
          </Badge>
        )}
        {l && (
          <span className="text-muted">
            at {l.shortCommit ?? 'the branch tip'}
            {l.cardRef ? ` after ${l.cardRef}` : ''}
          </span>
        )}
        {repo.current && (
          <span className="text-muted" data-testid={`${testId}-current`}>
            {repo.current.status === 'running' ? 'running now' : 'another run is waiting'}
          </span>
        )}
      </div>
      {l?.verdict === 'could_not_run' && (
        <p className="mt-1 text-muted">
          {l.reason ??
            l.suites
              .filter((s) => s.outcome === 'could_not_run')
              .map((s) => `${s.name}: ${s.reason ?? 'could not run'}`)
              .join('; ')}
        </p>
      )}
      {l?.verdict === 'failed' && (
        <ul className="mt-1 list-disc pl-5 text-muted">
          {l.suites
            .filter((s) => s.outcome === 'failed')
            .map((s) => (
              <li key={s.name}>
                <span className="text-fg">{s.name}</span>: {s.failed} failed
                {s.failing.length > 0 && (
                  <ul className="list-disc pl-5" data-testid={`${testId}-failing`}>
                    {s.failing.map((f, n) => (
                      <li
                        key={f.label}
                        className={`break-all font-mono text-xs${f.known ? ' text-subtle' : ''}`}
                        title={f.known ?? undefined}
                      >
                        {f.label}
                        {f.known && (
                          <span className="ml-1" data-testid={`post-merge-known-${n}`}>
                            <Badge tone="neutral">known</Badge>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
        </ul>
      )}
      {l && (l.images ?? []).length > 0 && (
        <ul className="mt-1 pl-5 text-muted" data-testid={`${testId}-images`}>
          {(l.images ?? []).map((im) => (
            <li key={im.name} data-testid={`${testId}-image-${im.name}`}>
              <span className="text-fg">Image {im.name}</span>: <ImageState image={im} />
              {im.failing.length > 0 && (
                <ul className="list-disc pl-5">
                  {im.failing.map((f) => (
                    <li key={f.label} className="break-all font-mono text-xs">
                      {f.label}
                      {f.known && <Badge tone="neutral">known</Badge>}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function ImageState({ image }: { image: PostMergeRepoImage }) {
  const at = image.shortCommit ? ` at ${image.shortCommit}` : '';
  switch (image.outcome) {
    case 'passed':
      return (
        <span>
          built and checked{at}
          {image.sizeBytes ? `, ${Math.round(image.sizeBytes / 1024 / 1024)} MB` : ''}
        </span>
      );
    case 'failed':
      return <span>failed{at}</span>;
    case 'could_not_run':
      return (
        <span>
          could not be built{at}
          {image.reason ? `: ${image.reason}` : ''}
        </span>
      );
    case 'skipped':
      return <span>not built{image.reason ? `: ${image.reason}` : ''}</span>;
    default:
      return <span>not built yet</span>;
  }
}

/**
 * "Run the full unit suites after each merge": every merge into a branch runs all confirmed unit suites of that
 * repository in full on the merged commit, and the latest result per repository. On by default; the project Owner and
 * organization Owners/Admins change it. Separate from the full E2E suite setting.
 */
export function PostMergeUnitsPanel({
  projectId,
  project,
  canChange,
}: {
  projectId: string;
  project: ProjectDetailResponse['project'];
  canChange: boolean;
}) {
  const set = useSetPostMergeUnits(projectId);
  const runs = usePostMergeRuns(projectId);
  const on = project.postMergeUnits ?? true;
  return (
    <Panel>
      <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold text-fg">
        Unit suites after each merge
        <Badge tone={on ? 'brand' : 'neutral'}>
          <span data-testid="post-merge-units-state">{on ? 'On' : 'Off'}</span>
        </Badge>
      </h2>
      <label className="flex items-start gap-2 text-sm text-fg">
        <input
          type="checkbox"
          className="mt-1"
          checked={on}
          disabled={!canChange || set.isPending}
          data-testid="post-merge-units-toggle"
          onChange={(e) => set.mutate(e.target.checked)}
        />
        <span>Run the full unit suites after each merge</span>
      </label>
      <p className="mt-2 text-sm text-muted">
        Every merge into a working branch runs all confirmed unit suites of that repository in full on the
        merged commit. Merges that land during a run are folded into one more run on the newest commit. It
        waits while the computer is busy and never holds a card.
      </p>
      {project.mergeCheck !== false && (
        <p className="mt-2 text-sm text-muted" data-testid="post-merge-units-merge-check">
          The merge check is on: suites it already ran before a merge are not run again here.
        </p>
      )}
      {!canChange && (
        <p className="mt-2 text-sm text-subtle" data-testid="post-merge-units-readonly">
          Only the project Owner and the organization's Owners and Admins can change this setting.
        </p>
      )}
      <ErrorBox error={set.error} />
      {runs.data && runs.data.repos.length > 0 && (
        <ul className="mt-3 divide-y divide-line border-t border-line">
          {runs.data.repos.map((r) => (
            <PostMergeRepoLine key={`${r.repoId}:${r.branch}`} repo={r} />
          ))}
        </ul>
      )}
      <KnownFailuresEditor
        projectId={projectId}
        entries={project.postMergeKnownFailures ?? []}
        repos={[...new Map((runs.data?.repos ?? []).map((r) => [r.repoId, r.repoName])).entries()]}
        canChange={canChange}
      />
    </Panel>
  );
}

type Draft = Omit<KnownEnvFailure, 'id'> & { id?: string };
const blank = (): Draft => ({ repoId: null, suite: '', file: '', test: '', environment: '', reason: '' });

/**
 * "Known environment-only failures": tests that always fail in a given environment, with the reason. They are shown as
 * known in the post-merge result and never open or extend a bug card. Owner and Admins edit; everyone else reads.
 */
function KnownFailuresEditor({
  projectId,
  entries,
  repos,
  canChange,
}: {
  projectId: string;
  entries: KnownEnvFailure[];
  repos: Array<[string, string]>;
  canChange: boolean;
}) {
  const save = useSetPostMergeKnownFailures(projectId);
  const [draft, setDraft] = useState<Draft[] | null>(null);
  const list: Draft[] = draft ?? entries;
  const change = (i: number, patch: Partial<Draft>) =>
    setDraft(list.map((e, n) => (n === i ? { ...e, ...patch } : e)));
  const repoName = (id: string | null) =>
    id ? (repos.find(([r]) => r === id)?.[1] ?? 'a removed repository') : 'all repositories';
  const field = 'min-h-9 rounded border border-line bg-surface px-2 text-sm';
  return (
    <div className="mt-4 border-t border-line pt-3" data-testid="post-merge-known-failures">
      <h3 className="text-sm font-semibold text-fg">Known environment-only failures</h3>
      <p className="mt-1 text-sm text-muted">
        These tests are shown as known in the post-merge result and never open or extend a bug card.
      </p>
      {list.length === 0 && <p className="mt-2 text-sm text-subtle">None listed.</p>}
      {!canChange && list.length > 0 && (
        <ul className="mt-2 list-disc pl-5 text-sm text-muted">
          {list.map((e) => (
            <li key={e.id ?? `${e.suite}:${e.file}:${e.test}`} data-testid="post-merge-known-entry">
              <span className="font-mono text-xs">
                {e.file}
                {e.test ? ` > ${e.test}` : ''}
              </span>{' '}
              ({e.suite}, {repoName(e.repoId)}) in {e.environment}: {e.reason}
            </li>
          ))}
        </ul>
      )}
      {canChange && (
        <>
          {list.map((e, i) => (
            <div
              key={e.id ?? `new-${i}`}
              className="mt-2 grid gap-2 sm:grid-cols-3"
              data-testid="post-merge-known-entry"
            >
              <select
                aria-label="Repository"
                className={field}
                value={e.repoId ?? ''}
                onChange={(ev) => change(i, { repoId: ev.target.value || null })}
              >
                <option value="">All repositories</option>
                {repos.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
              <input
                aria-label="Suite"
                placeholder="Suite"
                className={field}
                value={e.suite}
                onChange={(ev) => change(i, { suite: ev.target.value })}
              />
              <input
                aria-label="Test file"
                placeholder="Test file"
                className={field}
                value={e.file}
                onChange={(ev) => change(i, { file: ev.target.value })}
              />
              <input
                aria-label="Test (empty: the whole file)"
                placeholder="Test (empty: the whole file)"
                className={field}
                value={e.test}
                onChange={(ev) => change(i, { test: ev.target.value })}
              />
              <input
                aria-label="Environment"
                placeholder="Environment"
                className={field}
                value={e.environment}
                onChange={(ev) => change(i, { environment: ev.target.value })}
              />
              <div className="flex gap-2">
                <input
                  aria-label="Reason"
                  placeholder="Reason"
                  className={`${field} flex-1`}
                  value={e.reason}
                  onChange={(ev) => change(i, { reason: ev.target.value })}
                />
                <button
                  type="button"
                  className="text-sm text-danger underline"
                  onClick={() => setDraft(list.filter((_, n) => n !== i))}
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
          <div className="mt-2 flex gap-3">
            <button
              type="button"
              className="text-sm text-brand-text underline"
              onClick={() => setDraft([...list, blank()])}
            >
              Add
            </button>
            <button
              type="button"
              className="text-sm font-medium text-brand-text underline disabled:opacity-50"
              disabled={!draft || save.isPending}
              data-testid="post-merge-known-save"
              onClick={() => save.mutate(list, { onSuccess: () => setDraft(null) })}
            >
              Save
            </button>
          </div>
          <ErrorBox error={save.error} />
        </>
      )}
    </div>
  );
}
