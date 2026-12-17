import type { RecipeEnv } from '@aom/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { deliveryKey, useApproveRecipe, useDeploy } from '../../api/queries/delivery.ts';
import { setupKey } from '../../api/queries/deploy-setup.ts';
import { type EnvStatusDto, statusKey } from '../../api/queries/environments.ts';
import { type RecipeFilesState, useRecipeDryRun } from '../../api/queries/recipe-review.ts';
import { Badge, Button, Callout, Dialog, ErrorBox, useToast } from '../ui.tsx';
import { ReleaseSheet } from './ReleaseSheet.tsx';
import { omittedText, type RecipeCardViewer, recipeCardInfo, short } from './recipe-card.ts';
import { ScriptViewer } from './ScriptViewer.tsx';

const CHANGED_TEXT =
  'The recipe changed in the vault after you loaded it. Nothing was approved. Review the new version below.';

/**
 * The card of one environment of a recipe written by hand (no setup.json): what runs (the recipe entry, the script and the
 * other files of this version), its approval and dry-run state, and Dry run, Approve this version and Deploy.
 */
export function RecipeEnvCard({
  projectId,
  env,
  allEnvs,
  status,
  observedHash,
  approvedHash,
  lint,
  dryRunMissing,
  changes,
  releasesOn,
  live,
  files,
  viewer,
}: {
  projectId: string;
  env: RecipeEnv;
  /** Every environment of the recipe (one approval covers them all). */
  allEnvs: string[];
  status: EnvStatusDto | undefined;
  observedHash: string | null;
  approvedHash: string | null;
  lint: Array<{ level: 'error' | 'warn'; message: string; env?: string | undefined }>;
  dryRunMissing: string[];
  changes: string[];
  releasesOn: boolean;
  live: boolean;
  files: RecipeFilesState;
  viewer: RecipeCardViewer;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const approve = useApproveRecipe(projectId);
  const dryRun = useRecipeDryRun(projectId);
  const deploy = useDeploy(projectId);
  const [approving, setApproving] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [changed, setChanged] = useState(false);
  const envLint = lint.filter((l) => !l.env || l.env === env.name);
  const info = recipeCardInfo({
    env: { name: env.name, targets: env.targets, triggers: env.triggers },
    status,
    observedHash,
    approvedHash,
    lintErrors: lint.filter((l) => l.level === 'error').length,
    dryRunMissing,
    releasesOn,
    live,
    files: files.data,
    filesLoading: files.loading,
    viewer,
  });
  const n = env.name;
  const fileList = files.data?.status === 'done' && files.data.result?.ok ? files.data.result.files : [];
  const recipeFile = fileList.find((f) => f.path === 'recipe.yaml');
  const own = new Set([env.script, ...(env.smoke ? [env.smoke] : [])]);
  const scripts = [env.script, ...(env.smoke ? [env.smoke] : [])].map(
    (p) => fileList.find((f) => f.path === p) ?? { path: p, content: undefined, omitted: undefined },
  );
  const others = fileList.filter((f) => f.path !== 'recipe.yaml' && !own.has(f.path));
  const label = status ? (status as { label?: string }).label : undefined;

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: deliveryKey(projectId) });
    void qc.invalidateQueries({ queryKey: setupKey(projectId) });
    void qc.invalidateQueries({ queryKey: statusKey(projectId) });
    files.refresh();
  };
  const onChanged = (e: unknown): boolean => {
    if (e instanceof ApiError && e.code === 'recipe_changed') {
      setApproving(false);
      setChanged(true);
      refresh();
      return true;
    }
    return false;
  };

  const doApprove = () => {
    if (!info.versionHash || !info.filesCurrent) return;
    approve.mutate(info.versionHash, {
      onSuccess: () => {
        toast.success('Approved');
        setApproving(false);
        setChanged(false);
      },
      onError: (e) => void onChanged(e),
    });
  };
  const doDryRun = () => {
    if (!info.versionHash) return;
    setChanged(false);
    dryRun.mutate(
      { env: n, hash: info.versionHash },
      {
        onSuccess: (r) => {
          const refused = r.runs.find((x) => x.status === 'refused');
          if (refused) toast.error(refused.detail ?? refused.refusal ?? 'The dry run was refused.');
          else toast.success(r.message || 'Dry run started');
        },
        onError: (e) => {
          if (!onChanged(e)) toast.error(e instanceof Error ? e.message : 'The dry run could not start.');
        },
      },
    );
  };
  const doDeploy = () => {
    if (info.deploy.mode === 'release_sheet') {
      setReleasing(true);
      return;
    }
    deploy.mutate(
      { env: n },
      {
        onSuccess: (r) => {
          const runs = (r as { runs?: Array<{ status: string; detail?: string }> }).runs ?? [];
          const refused = runs.find((x) => x.status === 'refused');
          if (refused) toast.error(refused.detail ?? 'The deploy was refused.');
          else if (runs.some((x) => x.status === 'waiting_release'))
            toast.success('Waiting for release: open Releases.');
          else toast.success(r.message || 'Updating');
          void qc.invalidateQueries({ queryKey: statusKey(projectId) });
        },
        onError: (e) => toast.error(e instanceof Error ? e.message : 'The deploy could not start.'),
      },
    );
  };

  const reasonId = (a: string) => `recipe-${a}-reason-${n}`;
  const newestRun = status?.dryRuns?.find((r) => r.current) ?? status?.dryRuns?.[0];

  return (
    <li
      className="flex min-w-0 list-none flex-col gap-3 rounded-card border border-line bg-surface p-4"
      data-testid={`recipe-env-card-${n}`}
    >
      <section aria-labelledby={`recipe-env-title-${n}`} className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 id={`recipe-env-title-${n}`} className="min-w-0 font-semibold break-words text-fg">
            {label ?? n}
          </h3>
          <Badge tone={live ? 'danger' : 'info'}>{live ? 'Live' : 'Test'}</Badge>
          <Badge tone="neutral">Script written by hand</Badge>
        </div>
        {status?.stateText && (
          <p className="text-sm text-muted" data-testid={`recipe-state-${n}`}>
            {status.stateText}
          </p>
        )}

        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
          <dt className="text-subtle">Place</dt>
          <dd className="min-w-0 break-words text-fg">{env.targets.join(', ')}</dd>
          <dt className="text-subtle">Runs</dt>
          <dd className="min-w-0 font-mono text-xs break-all text-fg">
            {[env.script, ...env.args].join(' ')}
          </dd>
          {status?.rules && status.rules.length > 0 && (
            <>
              <dt className="text-subtle">Rules</dt>
              <dd className="min-w-0 text-fg">{status.rules.join(' ')}</dd>
            </>
          )}
          {env.secrets.length > 0 && (
            <>
              <dt className="text-subtle">Secrets</dt>
              <dd className="min-w-0 break-words text-fg">{env.secrets.join(', ')}</dd>
            </>
          )}
          {env.envFile && (
            <>
              <dt className="text-subtle">Settings file</dt>
              <dd className="min-w-0 font-mono text-xs break-all text-fg">{env.envFile}</dd>
            </>
          )}
        </dl>

        <div className="flex min-w-0 flex-col gap-1 text-sm">
          <p className="font-medium text-fg">Version</p>
          <p className="font-mono text-xs break-all text-muted" data-testid={`recipe-hash-${n}`}>
            {info.versionHash ?? 'none'}
          </p>
          <p className="text-fg" data-testid={`recipe-approval-${n}`}>
            {info.approval.text}
          </p>
          <p className="text-fg" data-testid={`recipe-tried-${n}`}>
            {info.tried.text}
          </p>
        </div>

        {changed && (
          <Callout tone="warning" role="alert" data-testid={`recipe-changed-${n}`}>
            {CHANGED_TEXT}
          </Callout>
        )}

        {envLint.length > 0 && (
          <Callout tone="warning" title="Problems in the recipe">
            <ul className="list-disc pl-5">
              {envLint.map((l) => (
                <li key={`${l.level}-${l.message}`}>{l.message}</li>
              ))}
            </ul>
          </Callout>
        )}

        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-sm font-medium text-fg">What runs</p>
          {files.loading && <p className="text-sm text-muted">Loading the files from the vault computer…</p>}
          {!files.loading &&
            (files.error || files.data?.status === 'failed' || files.data?.status === 'expired') && (
              <Callout
                tone="warning"
                data-testid={`recipe-files-error-${n}`}
                actions={
                  <Button size="sm" onClick={files.refresh}>
                    Load again
                  </Button>
                }
              >
                {files.error instanceof Error
                  ? files.error.message
                  : 'The vault computer did not send the files. Is it online?'}
              </Callout>
            )}
          {files.data?.status === 'done' && files.data.result && !files.data.result.ok && (
            <Callout
              tone="warning"
              actions={
                <Button size="sm" onClick={files.refresh}>
                  Load again
                </Button>
              }
            >
              {files.data.result.error}
            </Callout>
          )}
          {files.data?.status === 'done' && files.data.result?.ok && !info.filesCurrent && (
            <p className="text-sm text-warning">The files changed in the vault: checking again.</p>
          )}
          {scripts.map((f) => (
            <details key={f.path} open className="min-w-0" data-testid={`recipe-script-${n}`}>
              <summary className="cursor-pointer font-mono text-xs break-all text-fg">{f.path}</summary>
              {f.content !== undefined ? (
                <ScriptViewer label={f.path} text={f.content} testId={`recipe-script-text-${n}`} />
              ) : f.omitted ? (
                <p className="text-xs text-muted">{omittedText(f.omitted)}</p>
              ) : fileList.length > 0 ? (
                <p className="text-xs text-warning">Not in the vault.</p>
              ) : null}
            </details>
          ))}
          {recipeFile?.content !== undefined && (
            <details className="min-w-0">
              <summary className="cursor-pointer text-xs text-subtle">Show recipe.yaml</summary>
              <ScriptViewer label="recipe.yaml" text={recipeFile.content} testId={`recipe-yaml-${n}`} />
            </details>
          )}
          {others.length > 0 && (
            <details className="min-w-0">
              <summary className="cursor-pointer text-xs text-subtle">
                Other files of this version ({others.length})
              </summary>
              <div className="mt-2 flex flex-col gap-2">
                {others.map((f) => (
                  <div key={f.path} className="min-w-0">
                    <p className="font-mono text-xs break-all text-fg">{f.path}</p>
                    {f.content !== undefined ? (
                      <ScriptViewer label={f.path} text={f.content} />
                    ) : f.omitted ? (
                      <p className="text-xs text-muted">{omittedText(f.omitted)}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>

        {newestRun && (
          <div className="flex min-w-0 flex-col gap-1 text-sm" data-testid={`recipe-dry-run-result-${n}`}>
            <p className="font-medium text-fg">Last dry run</p>
            <p className="text-muted">
              {newestRun.status} · {new Date(newestRun.at).toLocaleString()} · version {short(newestRun.hash)}
              {newestRun.current ? '' : ' (older version)'}
            </p>
            {newestRun.summary && <p className="text-muted">{newestRun.summary}</p>}
            {newestRun.logTail && (
              <ScriptViewer
                label={`Dry run log of ${n}`}
                text={newestRun.logTail}
                testId={`recipe-dry-run-log-${n}`}
              />
            )}
          </div>
        )}

        {!releasesOn && (
          <p className="text-sm text-warning">Releases are paused for this project, so Deploy is off.</p>
        )}
        {status?.waitingRelease && (
          <p className="text-sm text-muted">A release is waiting: open Releases at the top of the page.</p>
        )}

        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap" data-testid={`recipe-actions-${n}`}>
          <Button
            className="min-h-11 w-full sm:w-auto"
            disabled={!info.dryRun.enabled}
            loading={dryRun.isPending}
            onClick={doDryRun}
            aria-describedby={info.dryRun.reason ? reasonId('dry-run') : undefined}
            data-testid={`recipe-dry-run-${n}`}
          >
            Dry run
          </Button>
          {info.approve.show && (
            <Button
              variant="primary"
              className="min-h-11 w-full sm:w-auto"
              disabled={!info.approve.enabled}
              onClick={() => setApproving(true)}
              aria-describedby={info.approve.reason ? reasonId('approve') : undefined}
              data-testid={`recipe-approve-${n}`}
            >
              Approve this version
            </Button>
          )}
          {info.deploy.show && (
            <Button
              className="min-h-11 w-full sm:w-auto"
              disabled={!info.deploy.enabled}
              loading={deploy.isPending}
              onClick={doDeploy}
              aria-describedby={info.deploy.reason ? reasonId('deploy') : undefined}
              data-testid={`recipe-deploy-${n}`}
            >
              {info.deploy.mode === 'release_sheet' ? 'Release' : 'Deploy'}
            </Button>
          )}
        </div>
        <div className="flex flex-col gap-0.5 text-xs text-subtle">
          {info.dryRun.reason && <p id={reasonId('dry-run')}>{info.dryRun.reason}</p>}
          {info.approve.show && info.approve.reason && <p id={reasonId('approve')}>{info.approve.reason}</p>}
          {info.deploy.show && info.deploy.reason && <p id={reasonId('deploy')}>{info.deploy.reason}</p>}
        </div>
      </section>

      {approving && (
        <Dialog
          open
          onOpenChange={(o) => !o && setApproving(false)}
          title="Approve this version"
          description="The Owner approves exactly the version shown. Nothing runs from it before you do."
          footer={
            <>
              <Button variant="ghost" onClick={() => setApproving(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={approve.isPending}
                onClick={doApprove}
                data-testid={`recipe-approve-confirm-${n}`}
              >
                Approve
              </Button>
            </>
          }
        >
          <div className="flex min-w-0 flex-col gap-3 text-sm" data-testid={`recipe-approve-dialog-${n}`}>
            <p className="text-fg">
              One approval covers every environment of this recipe: {allEnvs.join(', ')}.
            </p>
            {changes.length > 0 ? (
              <div>
                <p className="font-medium text-fg">What changed since the last approval</p>
                <ul className="mt-1 list-disc pl-5 text-muted">
                  {changes.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-muted">This is the first approval of this recipe.</p>
            )}
            <p className="font-mono text-xs break-all text-muted">{info.versionHash}</p>
            {!(approve.error instanceof ApiError && approve.error.code === 'recipe_changed') && (
              <ErrorBox error={approve.error} />
            )}
          </div>
        </Dialog>
      )}
      {releasing && (
        <ReleaseSheet projectId={projectId} env={n} label={label ?? n} onClose={() => setReleasing(false)} />
      )}
    </li>
  );
}
