import {
  CI_POSTGRES_VERSIONS,
  type CiChecksDto,
  type CiDefinition,
  type CiImportProposalDto,
  type CiJob,
  type CiRepoChecksDto,
  ciSlug,
  SECRET_NAME,
  validateCiDefinition,
} from '@aom/shared';
import { useState } from 'react';
import {
  useApproveCiDefinition,
  useCiChecks,
  useImportCi,
  useInspectCi,
  useRemoveCiDefinition,
  useSaveCiDefinition,
  useSetCiSecretGrant,
} from '../../api/queries/ci-checks.ts';
import { Section } from '../environments/Section.tsx';
import { Button, Callout, inputCls } from '../ui.tsx';
import { CiImportReview } from './CiImportReview.tsx';
import { CiRunResult } from './CiRunResult.tsx';

/**
 * CI checks per repository on the Environments page: one section per repository, each a list of jobs with ordered steps,
 * an optional test Postgres and secret names. Kept in the project vault (`delivery/ci/<repo>.yml`); any change waits for
 * the Owner's approval. A repository without CI checks is simply not checked.
 */
export function CiChecksBlock({ projectId }: { projectId: string }) {
  const q = useCiChecks(projectId);
  const inspect = useInspectCi(projectId);
  if (!q.data) return null;
  return (
    <Section
      id="ci-checks"
      title="CI checks"
      sub="Your repositories' own checks, run by Guildwise before a gated release."
      collapsible
      testId="ci-checks"
      actions={
        q.data.canEdit && (
          <Button size="sm" variant="ghost" loading={inspect.isPending} onClick={() => inspect.mutate()}>
            Check for changes
          </Button>
        )
      }
    >
      <CiChecksView projectId={projectId} data={q.data} />
    </Section>
  );
}

const statusText: Record<CiRepoChecksDto['status'], string> = {
  approved: 'Approved',
  awaiting_approval: "Waiting for the Owner's approval",
  changed: "Waiting for the Owner's approval",
  removed: 'Removed, waiting for approval',
  none: 'Not checked',
};

/** "Checked: a. Not checked: b (no CI checks). Waiting for approval: c." */
export function coverageText(repos: CiRepoChecksDto[]): string {
  const attached = repos.filter((r) => r.repoId);
  const checked = attached.filter((r) => r.covered).map((r) => r.repoName);
  const none = attached.filter((r) => r.status === 'none').map((r) => r.repoName);
  const waiting = attached.filter((r) => !r.covered && r.status !== 'none').map((r) => r.repoName);
  const parts: string[] = [];
  parts.push(`Checked: ${checked.length ? checked.join(', ') : 'none yet'}.`);
  if (none.length) parts.push(`Not checked: ${none.join(', ')} (no CI checks).`);
  if (waiting.length) parts.push(`Waiting for approval: ${waiting.join(', ')}.`);
  return parts.join(' ');
}

export function CiChecksView({ projectId, data }: { projectId: string; data: CiChecksDto }) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted" data-testid="ci-coverage">
        {coverageText(data.repos)} A repository without CI checks is simply not checked; that is not an error.
      </p>
      {data.workstationProblem && data.canEdit && (
        <Callout tone="warning" data-testid="ci-workstation-problem">
          {data.workstationProblem}
        </Callout>
      )}
      {data.repos.map((r) => (
        <CiRepoSection
          key={r.path}
          projectId={projectId}
          repo={r}
          canEdit={data.canEdit}
          canApprove={data.canApprove}
        />
      ))}
    </div>
  );
}

const emptyJob = (n: number): CiJob => ({
  name: n === 1 ? 'test' : `job ${n}`,
  services: [],
  secrets: [],
  steps: [{ name: 'Step 1', run: '' }],
});

function CiRepoSection({
  projectId,
  repo,
  canEdit,
  canApprove,
}: {
  projectId: string;
  repo: CiRepoChecksDto;
  canEdit: boolean;
  canApprove: boolean;
}) {
  const [editing, setEditing] = useState<CiDefinition | null>(null);
  const [importing, setImporting] = useState<CiImportProposalDto | null>(null);
  const save = useSaveCiDefinition(projectId);
  const importCi = useImportCi(projectId);
  const approve = useApproveCiDefinition(projectId);
  const remove = useRemoveCiDefinition(projectId);
  const grant = useSetCiSecretGrant(projectId);
  const lintErrors = repo.lint.filter((l) => l.level === 'error');
  const waiting =
    repo.status === 'awaiting_approval' || repo.status === 'changed' || repo.status === 'removed';
  const def = repo.definition;
  const error = (save.error ??
    approve.error ??
    remove.error ??
    grant.error ??
    importCi.error) as Error | null;
  return (
    <section
      className="rounded-card border border-line bg-surface p-4"
      id={`ci-${ciSlug(repo.repoName)}`}
      data-testid={`ci-repo-${ciSlug(repo.repoName)}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">
          {repo.repoName}
          {!repo.repoId && <span className="ml-2 text-xs text-subtle">(not attached)</span>}
        </h3>
        <span
          className={`rounded-full px-2 py-0.5 text-xs ${repo.covered ? 'bg-success-soft text-success' : 'bg-surface-2 text-muted'}`}
          data-testid="ci-status"
        >
          {statusText[repo.status]}
        </span>
      </div>
      {repo.pendingWrite && <p className="mt-2 text-sm text-muted">Saving to the project vault…</p>}
      {repo.lastWriteError && (
        <Callout tone="danger" className="mt-2" data-testid="ci-write-error">
          {repo.lastWriteError}
        </Callout>
      )}
      {repo.parseError && (
        <Callout tone="danger" className="mt-2">
          {repo.parseError}
        </Callout>
      )}
      {error && (
        <Callout tone="danger" className="mt-2" data-testid="ci-error">
          {error.message}
        </Callout>
      )}
      {importing && repo.repoId ? (
        <CiImportReview
          proposal={importing}
          saving={save.isPending}
          onCancel={() => setImporting(null)}
          onSave={(definition) =>
            save.mutate(
              {
                repoId: repo.repoId as string,
                definition,
                baseSha256: importing.existing?.sha256 ?? null,
                importedFrom: { source: importing.source, commit: importing.commit.sha },
              },
              { onSuccess: () => setImporting(null) },
            )
          }
        />
      ) : editing && repo.repoId ? (
        <CiJobEditor
          initial={editing}
          saving={save.isPending}
          onCancel={() => setEditing(null)}
          onSave={(definition) =>
            save.mutate(
              { repoId: repo.repoId as string, definition, baseSha256: repo.observedSha256 },
              { onSuccess: () => setEditing(null) },
            )
          }
        />
      ) : (
        <>
          {def ? (
            <ol className="mt-3 space-y-3">
              {def.jobs.map((j) => (
                <li key={j.name} data-testid="ci-job">
                  <div className="text-sm font-medium">
                    {j.name}
                    {j.workdir && <span className="ml-2 text-xs text-subtle">in {j.workdir}</span>}
                    {j.timeoutMin && (
                      <span className="ml-2 text-xs text-subtle">at most {j.timeoutMin} min</span>
                    )}
                  </div>
                  <ol className="ml-4 list-decimal text-sm">
                    {j.steps.map((s, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: steps are ordered and may repeat names
                      <li key={i} data-testid="ci-step">
                        {s.name}: <code className="font-mono text-xs">{s.run}</code>
                        {s.workdir && <span className="ml-2 text-xs text-subtle">in {s.workdir}</span>}
                        {s.env && (
                          <span className="ml-2 text-xs text-subtle">
                            with {Object.keys(s.env).join(', ')}
                          </span>
                        )}
                      </li>
                    ))}
                  </ol>
                  {j.env && (
                    <div className="text-xs text-muted" data-testid="ci-env">
                      Variables: {Object.keys(j.env).join(', ')}
                    </div>
                  )}
                  {j.services.map((s) => (
                    <div key={s.kind} className="text-xs text-muted" data-testid="ci-service">
                      Test Postgres {s.version}
                    </div>
                  ))}
                  {repo.secrets
                    .filter((s) => s.job === j.name)
                    .map((s) => (
                      <div key={s.name} className="flex items-center gap-2 text-xs" data-testid="ci-secret">
                        <code className="font-mono">{s.name}</code>
                        <span className={s.granted ? 'text-success' : 'text-warning'}>
                          {s.granted ? 'granted' : "needs the Owner's grant"}
                        </span>
                        {canApprove && repo.repoId && (
                          <Button
                            size="sm"
                            variant="link"
                            onClick={() =>
                              grant.mutate({
                                repoId: repo.repoId as string,
                                job: j.name,
                                secret: s.name,
                                granted: !s.granted,
                              })
                            }
                          >
                            {s.granted ? 'Revoke' : 'Grant'}
                          </Button>
                        )}
                      </div>
                    ))}
                </li>
              ))}
            </ol>
          ) : (
            <p className="mt-2 text-sm text-muted">No CI checks: this repository is not checked.</p>
          )}
          {repo.changes.length > 0 && (
            <div className="mt-3 text-sm" data-testid="ci-changes">
              <div className="font-medium">What changed</div>
              <ul className="ml-4 list-disc">
                {repo.changes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {canApprove && waiting && repo.repoId && (
              <Button
                size="sm"
                variant="primary"
                disabled={lintErrors.length > 0}
                loading={approve.isPending}
                title={lintErrors.map((l) => l.message).join('; ') || undefined}
                onClick={() =>
                  approve.mutate({
                    repoId: repo.repoId as string,
                    sha256: repo.status === 'removed' ? null : repo.observedSha256,
                  })
                }
              >
                Approve
              </Button>
            )}
            {canEdit && repo.repoId && (
              <Button
                size="sm"
                onClick={() =>
                  setEditing(structuredClone(def ?? { version: 1, repo: repo.repoName, jobs: [emptyJob(1)] }))
                }
              >
                {def ? 'Edit' : 'Add CI checks'}
              </Button>
            )}
            {canEdit && repo.repoId && (
              <Button
                size="sm"
                data-testid="ci-import"
                loading={importCi.isPending}
                onClick={() =>
                  importCi.mutate(
                    { repoId: repo.repoId as string, source: 'github-actions' },
                    { onSuccess: (p) => setImporting(p) },
                  )
                }
              >
                Import from GitHub Actions
              </Button>
            )}
            {canApprove && def && repo.repoId && (
              <Button
                size="sm"
                variant="danger-ghost"
                loading={remove.isPending}
                onClick={() =>
                  remove.mutate({ repoId: repo.repoId as string, baseSha256: repo.observedSha256 })
                }
              >
                Remove CI checks
              </Button>
            )}
          </div>
          {canApprove && lintErrors.length > 0 && (
            <p className="mt-2 text-xs text-danger">{lintErrors.map((l) => l.message).join('; ')}</p>
          )}
        </>
      )}
      {!editing && <CiRunResult projectId={projectId} repo={repo} />}
    </section>
  );
}

/** `NAME=value` lines into variables (blank lines ignored); undefined when there are none. */
export function parseEnvLines(text: string): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const eq = line.indexOf('=');
    const name = (eq < 0 ? line : line.slice(0, eq)).trim();
    if (name) env[name] = eq < 0 ? '' : line.slice(eq + 1);
  }
  return Object.keys(env).length ? env : undefined;
}

export const envLines = (env: Record<string, string> | undefined): string =>
  Object.entries(env ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

const sameEnv = (a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean => {
  const ka = Object.keys(a ?? {});
  const kb = Object.keys(b ?? {});
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b ?? {}, k) && a?.[k] === b?.[k]);
};

/**
 * Variables edited as text, so a half-typed line is kept while typing. When the variables underneath change
 * from outside (a job or step was removed or moved, so this row now shows another one), the text follows them.
 */
function EnvField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: Record<string, string> | undefined;
  onChange: (env: Record<string, string> | undefined) => void;
}) {
  const [typed, setText] = useState(() => envLines(value));
  const inSync = sameEnv(parseEnvLines(typed), value);
  const text = inSync ? typed : envLines(value);
  if (!inSync) setText(text);
  return (
    <label className="block text-sm">
      <span className="sr-only">{label}</span>
      <textarea
        className={`${inputCls} font-mono`}
        aria-label={label}
        placeholder={label}
        rows={Math.max(1, Math.min(6, text.split('\n').length))}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parseEnvLines(e.target.value));
        }}
      />
    </label>
  );
}

function move<T>(list: T[], i: number, by: -1 | 1): T[] {
  const j = i + by;
  if (j < 0 || j >= list.length) return list;
  const out = [...list];
  [out[i], out[j]] = [out[j] as T, out[i] as T];
  return out;
}

/** Edits a local copy of a definition: jobs, steps (with Move up / Move down), a test Postgres and secret names. */
export function CiJobEditor({
  initial,
  saving,
  saveDisabled,
  onSave,
  onCancel,
}: {
  initial: CiDefinition;
  saving?: boolean;
  /** The save stays disabled (an import over existing checks needs the Replace confirmation first). */
  saveDisabled?: boolean;
  onSave: (d: CiDefinition) => void;
  onCancel: () => void;
}) {
  const [def, setDef] = useState<CiDefinition>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const setJob = (i: number, job: CiJob) =>
    setDef({ ...def, jobs: def.jobs.map((j, k) => (k === i ? job : j)) });
  return (
    <div className="mt-3 space-y-4" data-testid="ci-editor">
      {def.jobs.map((job, ji) => (
        <fieldset
          // biome-ignore lint/suspicious/noArrayIndexKey: jobs are edited in place, their names change while typing
          key={ji}
          className="space-y-2 rounded-control border border-line p-3"
          data-testid="ci-edit-job"
        >
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-sm">
              Job name
              <input
                className={inputCls}
                aria-label="Job name"
                value={job.name}
                onChange={(e) => setJob(ji, { ...job, name: e.target.value })}
              />
            </label>
            <label className="text-sm">
              Working folder
              <input
                className={inputCls}
                aria-label="Working folder"
                value={job.workdir ?? ''}
                onChange={(e) => {
                  const { workdir: _w, ...rest } = job;
                  setJob(ji, e.target.value ? { ...rest, workdir: e.target.value } : rest);
                }}
              />
            </label>
            <label className="text-sm">
              Timeout (min)
              <input
                className={inputCls}
                aria-label="Timeout in minutes"
                inputMode="numeric"
                value={job.timeoutMin ?? ''}
                onChange={(e) => {
                  const { timeoutMin: _t, ...rest } = job;
                  const n = Number.parseInt(e.target.value, 10);
                  setJob(ji, Number.isFinite(n) ? { ...rest, timeoutMin: n } : rest);
                }}
              />
            </label>
            <Button
              size="sm"
              variant="danger-ghost"
              onClick={() => setDef({ ...def, jobs: def.jobs.filter((_, k) => k !== ji) })}
            >
              Remove job
            </Button>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={job.services.length > 0}
              onChange={(e) =>
                setJob(ji, {
                  ...job,
                  services: e.target.checked
                    ? [{ kind: 'postgres', version: '16', database: 'test', urlEnv: 'DATABASE_URL' }]
                    : [],
                })
              }
            />
            Test Postgres
            {job.services[0] && (
              <select
                aria-label="Postgres version"
                className={inputCls}
                value={job.services[0].version}
                onChange={(e) =>
                  setJob(ji, {
                    ...job,
                    services: [
                      { ...(job.services[0] as CiJob['services'][number]), version: e.target.value as '16' },
                    ],
                  })
                }
              >
                {CI_POSTGRES_VERSIONS.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            )}
          </label>
          <label className="block text-sm">
            Secret names (comma separated, UPPER_SNAKE_CASE; each needs the Owner's grant)
            <input
              className={inputCls}
              aria-label="Secret names"
              value={job.secrets.join(', ')}
              onChange={(e) =>
                setJob(ji, {
                  ...job,
                  secrets: e.target.value
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
            />
          </label>
          <EnvField
            label="Variables (NAME=value, one per line)"
            value={job.env}
            onChange={(env) => {
              const { env: _e, ...rest } = job;
              setJob(ji, env ? { ...rest, env } : rest);
            }}
          />
          {job.secrets.some((s) => !SECRET_NAME.test(s)) && (
            <p className="text-xs text-danger">A secret name is UPPER_SNAKE_CASE, for example NPM_TOKEN.</p>
          )}
          <ol className="space-y-2">
            {job.steps.map((s, si) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: steps are reordered by index
              <li key={si} className="flex flex-wrap items-center gap-2" data-testid="ci-edit-step">
                <span className="text-xs text-subtle">{si + 1}.</span>
                <input
                  className={inputCls}
                  aria-label={`Step ${si + 1} name`}
                  value={s.name}
                  onChange={(e) =>
                    setJob(ji, {
                      ...job,
                      steps: job.steps.map((x, k) => (k === si ? { ...x, name: e.target.value } : x)),
                    })
                  }
                />
                <input
                  className={`${inputCls} font-mono`}
                  aria-label={`Step ${si + 1} command`}
                  value={s.run}
                  onChange={(e) =>
                    setJob(ji, {
                      ...job,
                      steps: job.steps.map((x, k) => (k === si ? { ...x, run: e.target.value } : x)),
                    })
                  }
                />
                <input
                  className={inputCls}
                  aria-label={`Step ${si + 1} folder`}
                  placeholder="Folder (optional)"
                  value={s.workdir ?? ''}
                  onChange={(e) => {
                    const { workdir: _w, ...rest } = s;
                    const step = e.target.value ? { ...rest, workdir: e.target.value } : rest;
                    setJob(ji, { ...job, steps: job.steps.map((x, k) => (k === si ? step : x)) });
                  }}
                />
                <EnvField
                  label={`Step ${si + 1} variables`}
                  value={s.env}
                  onChange={(env) => {
                    const { env: _e, ...rest } = s;
                    const step = env ? { ...rest, env } : rest;
                    setJob(ji, { ...job, steps: job.steps.map((x, k) => (k === si ? step : x)) });
                  }}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Move step ${si + 1} up`}
                  disabled={si === 0}
                  onClick={() => setJob(ji, { ...job, steps: move(job.steps, si, -1) })}
                >
                  Move up
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Move step ${si + 1} down`}
                  disabled={si === job.steps.length - 1}
                  onClick={() => setJob(ji, { ...job, steps: move(job.steps, si, 1) })}
                >
                  Move down
                </Button>
                <Button
                  size="sm"
                  variant="danger-ghost"
                  aria-label={`Remove step ${si + 1}`}
                  onClick={() => setJob(ji, { ...job, steps: job.steps.filter((_, k) => k !== si) })}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ol>
          <Button
            size="sm"
            onClick={() =>
              setJob(ji, { ...job, steps: [...job.steps, { name: `Step ${job.steps.length + 1}`, run: '' }] })
            }
          >
            Add step
          </Button>
        </fieldset>
      ))}
      <Button
        size="sm"
        onClick={() => setDef({ ...def, jobs: [...def.jobs, emptyJob(def.jobs.length + 1)] })}
      >
        Add job
      </Button>
      {problem && (
        <Callout tone="danger" data-testid="ci-editor-problem">
          {problem}
        </Callout>
      )}
      <div className="flex gap-2">
        <Button
          variant="primary"
          loading={saving}
          disabled={saveDisabled}
          data-testid="ci-editor-save"
          onClick={() => {
            const v = validateCiDefinition(def);
            if (!v.ok) {
              setProblem(v.error);
              return;
            }
            setProblem(null);
            onSave(v.definition);
          }}
        >
          Save
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
