import {
  hasStopProblem,
  isLiveRunState,
  RUN_STOP_TIMEOUT_REASON,
  type RunEnvironmentDto,
  type RunEnvState,
  type RunServiceState,
  runDockerLine,
  runSourceReasonText,
  stopCauseText,
  stopProblemText,
} from '@aom/shared';
import { ArrowUpFromLine, ExternalLink, RefreshCw, RotateCw, Square, Timer, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import {
  useDismissRun,
  useExtendRun,
  useRestartRun,
  useRetryRun,
  useStopRun,
} from '../../api/queries/runs.ts';
import { Badge, Button, ConfirmDialog, ErrorBox, Panel, useToast } from '../ui.tsx';
import { runnerCommandHelp, runnerCommandString, useWorkstationCli } from '../workstations/RunnerCommand.tsx';
import { RunLogs } from './RunLogs.tsx';
import { useRunKeepAlive } from './useRunKeepAlive.ts';

/** The Docker switches whose place names a runner command (the project switch is changed in the app). */
const RUNNER_COMMAND_OFF: ReadonlySet<string> = new Set(['ceiling', 'docker_none', 'setup']);

/** What the environment is for: a card's test copy, a try of the run steps, or a manual run. */
export function purposeLabel(env: Pick<RunEnvironmentDto, 'purpose' | 'cardRef' | 'origin'>): string {
  if (env.purpose === 'test') return env.cardRef ? `Test copy for ${env.cardRef}` : 'Test copy';
  if (env.origin === 'try' || env.origin === 'try_keep') return 'Test copy · try of the run steps';
  return 'Test copy · manual';
}

type Tone = 'neutral' | 'brand' | 'success' | 'warning' | 'danger' | 'info';

export const ENV_STATE_LABEL: Record<RunEnvState, string> = {
  requested: 'Waiting for the computer',
  preparing: 'Preparing',
  queued: 'Queued',
  starting: 'Starting',
  healthy: 'Running',
  degraded: 'Degraded',
  stopping: 'Stopping',
  stopped: 'Stopped',
  failed: 'Failed',
};
const ENV_TONE: Record<RunEnvState, Tone> = {
  requested: 'neutral',
  preparing: 'info',
  queued: 'neutral',
  starting: 'info',
  healthy: 'success',
  degraded: 'warning',
  stopping: 'neutral',
  stopped: 'neutral',
  failed: 'danger',
};
const SVC_TONE: Record<RunServiceState, Tone> = {
  pending: 'neutral',
  starting: 'info',
  healthy: 'success',
  unhealthy: 'warning',
  exited: 'danger',
  stopped: 'neutral',
  failed: 'danger',
};

/** "in 7 h 40 min" / "3 min ago" for the expiry line. */
export function untilText(iso: string, now = Date.now()): string {
  const diff = Date.parse(iso) - now;
  const mins = Math.max(0, Math.round(Math.abs(diff) / 60_000));
  const h = Math.floor(mins / 60);
  const body = h > 0 ? `${h} h ${mins % 60} min` : `${mins} min`;
  return diff >= 0 ? `in ${body}` : `${body} ago`;
}

const minutesText = (ms: number) => {
  const mins = Math.floor(Math.max(0, ms) / 60_000);
  if (mins < 1) return 'less than a minute';
  const h = Math.floor(mins / 60);
  return h > 0 ? `${h} h ${mins % 60} min` : `${mins} min`;
};

/** "Stopping for 7 min." and, once the server sent the stop again, "The stop was sent again 2 min ago." */
export function stoppingText(since: string, resentAt: string | null, now = Date.now()): string {
  const base = `Stopping for ${minutesText(now - Date.parse(since))}.`;
  return resentAt ? `${base} ${resentText(resentAt, now)}` : base;
}

/** The re-send sentence of `stoppingText`. */
export function resentText(resentAt: string, now = Date.now()): string {
  return `The stop was sent again ${minutesText(now - Date.parse(resentAt))} ago.`;
}

/** Only web links are made clickable (a URL comes from the runner, so `javascript:` and the like are never links). */
const isWebUrl = (u: string) => /^https?:\/\//i.test(u);

const short = (sha: string | null) => (sha ? sha.slice(0, 8) : 'resolving');
const clock = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });

/**
 * One run environment: state, services with their links and ports, the commit of every repository, when it stops (with
 * Extend), Stop, and a live log tail. Used on the card page, the project board and the Workstations page.
 */
export function RunPanel({ env, showProject = false }: { env: RunEnvironmentDto; showProject?: boolean }) {
  const stop = useStopRun();
  const extend = useExtendRun();
  const restart = useRestartRun();
  const retry = useRetryRun();
  const dismiss = useDismissRun();
  const toast = useToast();
  const [logs, setLogs] = useState(false);
  const [confirm, setConfirm] = useState(false);
  // the run's workstation's own runner command, for the Docker line's "change it in" places
  const ws = useWorkstationCli(env.workstationId);
  const dockerLine = runDockerLine(env.docker, (sub) => runnerCommandString(ws, sub));
  // the help line when the line names a runner command of a workstation whose command is not known
  const dockerHelp =
    env.docker && !env.docker.allowed && env.docker.off.some((k) => RUNNER_COMMAND_OFF.has(k))
      ? runnerCommandHelp(ws).trim()
      : '';
  const live = isLiveRunState(env.state);
  const remote =
    typeof location !== 'undefined' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const ports = env.servicesStatus.flatMap((s) => s.ports.map((p) => p.port));
  useRunKeepAlive(env);
  const problem = env.stopProblem && hasStopProblem(env.stopProblem) ? env.stopProblem : null;

  return (
    <Panel
      data-testid={`run-${env.id}`}
      title={
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold tracking-wide text-muted uppercase" data-testid="run-kind">
            {purposeLabel(env)}
          </span>
          <span>
            {showProject ? `${env.projectKey} · ` : ''}
            {env.sources.map((s) => `${s.repoName}@${s.branch}`).join(', ')}
          </span>
          {env.waiting ? (
            <Badge tone="warning" data-testid="run-state">
              Waiting for you
            </Badge>
          ) : (
            <Badge tone={ENV_TONE[env.state]} data-testid="run-state">
              {ENV_STATE_LABEL[env.state]}
            </Badge>
          )}
        </span>
      }
      actions={
        (live || env.canRestart || env.canRetry || env.canDismiss) && (
          <>
            {env.canRetry && (
              <Button
                size="sm"
                data-testid="run-retry"
                loading={retry.isPending}
                title="Start it again with the same repositories, branches and services"
                onClick={() =>
                  retry.mutate(env.id, { onSuccess: () => toast.success('Starting the environment again') })
                }
              >
                <RefreshCw aria-hidden="true" className="size-4" />
                Try again
              </Button>
            )}
            {env.canDismiss && (
              <Button
                size="sm"
                variant="ghost"
                data-testid="run-dismiss"
                loading={dismiss.isPending}
                onClick={() => dismiss.mutate(env.id)}
              >
                <X aria-hidden="true" className="size-4" />
                Dismiss
              </Button>
            )}
            {env.canRestart && (
              <>
                <Button
                  size="sm"
                  data-testid="run-restart"
                  loading={restart.isPending}
                  title="Stop the services and start them again from the saved plan, at the same commit"
                  onClick={() =>
                    restart.mutate(
                      { id: env.id },
                      { onSuccess: () => toast.success('Restarting the environment') },
                    )
                  }
                >
                  <RotateCw aria-hidden="true" className="size-4" />
                  Restart
                </Button>
                <Button
                  size="sm"
                  data-testid="run-update-restart"
                  loading={restart.isPending}
                  title="Bring the run worktrees up to the head of their branches, then restart"
                  onClick={() =>
                    restart.mutate(
                      { id: env.id, update: true },
                      { onSuccess: () => toast.success('Updating and restarting the environment') },
                    )
                  }
                >
                  <ArrowUpFromLine aria-hidden="true" className="size-4" />
                  Update &amp; restart
                </Button>
              </>
            )}
            {live && env.canExtend && (
              <Button
                size="sm"
                data-testid="run-extend"
                loading={extend.isPending}
                onClick={() =>
                  extend.mutate({ id: env.id }, { onSuccess: () => toast.success('Environment extended') })
                }
              >
                <Timer aria-hidden="true" className="size-4" />
                Extend
              </Button>
            )}
            {live && env.canStop && (
              <Button
                size="sm"
                variant="danger-ghost"
                data-testid="run-stop"
                loading={stop.isPending}
                onClick={() => setConfirm(true)}
              >
                <Square aria-hidden="true" className="size-4" />
                Stop
              </Button>
            )}
          </>
        )
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-muted">
          On {env.workstationName}
          {env.requestedBy.name ? `, started by ${env.requestedBy.name}` : ''}
          {env.cardRef ? ` for ${env.cardRef}` : ''}.{' '}
          {env.activity && live && <span data-testid="run-activity">{env.activity}.</span>}{' '}
          <Link
            to={`/p/${env.projectKey}/environments#start-steps`}
            className="text-brand-text underline-offset-2 hover:underline"
            data-testid="run-how-it-starts"
          >
            How it starts
          </Link>
        </p>
        {env.queue && (
          <div role="status" className="rounded-control bg-sunken p-3" data-testid="run-queue">
            <p className="font-medium">Queued: waiting for the environment of {env.queue.label} to stop</p>
            <p className="mt-1 text-muted">
              The app has a fixed port{env.queue.ports.length ? ` (${env.queue.ports.join(', ')})` : ''}, so
              it cannot run next to another copy. It starts by itself afterwards; the other environment is not
              touched.
            </p>
          </div>
        )}
        {(env.urls?.baseUrl || env.urls?.apiUrl) && live && !env.queue && (
          <p className="text-muted" data-testid="run-urls">
            {env.urls?.baseUrl && (
              <>
                App:{' '}
                {isWebUrl(env.urls?.baseUrl ?? '') ? (
                  <a href={env.urls.baseUrl} className="text-brand-text underline-offset-2 hover:underline">
                    {env.urls.baseUrl}
                  </a>
                ) : (
                  env.urls.baseUrl
                )}
              </>
            )}
            {env.urls?.baseUrl && env.urls.apiUrl && env.urls.apiUrl !== env.urls.baseUrl && ' · '}
            {env.urls?.apiUrl && env.urls.apiUrl !== env.urls.baseUrl && <>API: {env.urls.apiUrl}</>}
          </p>
        )}
        {env.waiting && (
          <div
            role="status"
            className="rounded-control bg-warning-soft p-3 text-warning-soft-fg"
            data-testid="run-waiting"
          >
            <p className="font-medium">The DevOps engineer is waiting for you: {env.waiting.action}</p>
            {env.waiting.reason && <p className="mt-1 whitespace-pre-wrap">{env.waiting.reason}</p>}
            {env.devopsRequestId && (
              <p className="mt-2">
                <Link
                  to={`/settings/computers?devopsRequest=${env.devopsRequestId}`}
                  className="text-brand-text underline-offset-2 hover:underline"
                  data-testid="run-devops-link"
                >
                  Answer on the DevOps request
                </Link>
              </p>
            )}
          </div>
        )}
        {env.state === 'failed' && (env.failureReason || env.lastError) && (
          <div role="alert" className="rounded-control border border-line p-3" data-testid="run-failure">
            <p className="font-medium text-danger">Why it failed</p>
            <p className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap" data-testid="run-error">
              {env.failureReason ?? env.lastError}
            </p>
            {env.devopsRequestId && (
              <p className="mt-2">
                <Link
                  to={`/settings/computers?devopsRequest=${env.devopsRequestId}`}
                  className="text-brand-text underline-offset-2 hover:underline"
                  data-testid="run-devops-link"
                >
                  Open the DevOps request
                </Link>
              </p>
            )}
          </div>
        )}
        {env.lastError && env.state !== 'stopped' && env.state !== 'failed' && (
          <p role="alert" className="text-danger" data-testid="run-error">
            {env.lastError}
          </p>
        )}
        {!env.waiting &&
        (env.state === 'requested' || env.state === 'preparing' || env.state === 'starting') ? (
          env.replayed && !env.devopsRequestId ? (
            <p className="text-muted" data-testid="run-working">
              Starting from the saved run plan{env.planVersion ? ` (version ${env.planVersion})` : ''}: no
              DevOps run is needed. If it fails, the DevOps engineer of {env.workstationName} repairs the
              plan.
            </p>
          ) : (
            <p className="text-muted" data-testid="run-working">
              The DevOps engineer of {env.workstationName} is working out how to run this project. The
              services appear here as they start.
            </p>
          )
        ) : null}

        {env.servicesStatus.length > 0 && (
          <ul
            className="flex flex-col divide-y divide-line rounded-control border border-line"
            data-testid="run-services"
          >
            {env.servicesStatus.map((s) => (
              <li key={s.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <span className="font-medium">{s.name}</span>
                <Badge tone={SVC_TONE[s.state]}>{s.state}</Badge>
                {s.restarts > 0 && <span className="text-xs text-muted">restarted {s.restarts}x</span>}
                {s.sandbox === 'docker' && (
                  <Badge
                    tone="warning"
                    data-testid="run-unsandboxed"
                    title="Docker is allowed for this project; this service is not in the private space"
                  >
                    Docker: outside the private space
                  </Badge>
                )}
                {s.sandbox === 'off' && (
                  <Badge
                    tone="warning"
                    data-testid="run-unsandboxed"
                    title="The Guildwise app could not put this service in the private space (bubblewrap missing or the private space is off)"
                  >
                    No private space
                  </Badge>
                )}
                {s.ports.map((p) => (
                  <span
                    key={p.name}
                    className="tnum text-xs text-muted"
                    title={p.wanted && p.wanted !== p.port ? `port ${p.wanted} was taken` : undefined}
                  >
                    {p.name} {p.port}
                    {p.wanted && p.wanted !== p.port ? ` (was ${p.wanted})` : ''}
                  </span>
                ))}
                {live &&
                  s.state === 'healthy' &&
                  s.urls.filter(isWebUrl).map((u) => (
                    <a
                      key={u}
                      href={u}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-brand-text underline-offset-2 hover:underline"
                    >
                      {u}
                      <ExternalLink aria-hidden="true" className="size-3" />
                    </a>
                  ))}
                {s.lastError && s.state !== 'healthy' && (
                  <span className="basis-full text-xs text-danger">{s.lastError}</span>
                )}
              </li>
            ))}
          </ul>
        )}

        <ul className="text-xs text-muted" data-testid="run-commits">
          {env.sources.map((s) => {
            // A submodule of the card's repository runs at its pin, not at its branch: the branch is not shown.
            const pinned = s.reason?.kind === 'pinned' || s.reason?.kind === 'pin_changed';
            return (
              <li key={s.repoId}>
                {s.repoName}:{' '}
                {pinned ? null : (
                  <>
                    <span className="font-mono">{s.branch}</span>{' '}
                  </>
                )}
                at{' '}
                <span className="font-mono" title={s.commit ?? undefined}>
                  {short(s.commit)}
                </span>
                {s.reason && (
                  <span data-testid="run-commit-reason"> · {runSourceReasonText(s.reason)}</span>
                )}
              </li>
            );
          })}
        </ul>

        {dockerLine && (
          <p
            className={env.docker?.allowed ? 'text-xs text-muted' : 'text-xs text-warning'}
            data-testid="run-docker"
          >
            {dockerLine}
            {dockerHelp && (
              <span className="block text-xs text-muted" data-testid="run-docker-help">
                {dockerHelp}
              </span>
            )}
          </p>
        )}

        {live && env.inUse ? (
          <p className="text-xs text-muted" data-testid="run-expiry">
            Kept while the tester works on it.
          </p>
        ) : (
          live &&
          env.expiresAt && (
            <p className="text-xs text-muted" data-testid="run-expiry">
              {env.purpose === 'manual' && env.idleMinutes && env.healthyAt
                ? `Stops after ${env.idleMinutes} min without use, at ${clock(env.expiresAt)} (${untilText(env.expiresAt)}).`
                : `Stops by itself at ${clock(env.expiresAt)} (${untilText(env.expiresAt)}).`}
            </p>
          )
        )}
        {problem && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 rounded-md border border-danger/40 p-2 text-sm text-danger"
            data-testid="run-stop-problem"
          >
            <span className="flex-1">Could not stop: {stopProblemText(problem)}.</span>
            {env.canStop && (
              <Button
                size="sm"
                variant="secondary"
                loading={stop.isPending}
                onClick={() => stop.mutate(env.id)}
                data-testid="run-stop-again"
              >
                <Square aria-hidden="true" className="size-4" />
                Stop again
              </Button>
            )}
          </div>
        )}
        {env.state === 'stopping' && env.stoppingSince && (
          <p className="text-xs text-muted" data-testid="run-stopping">
            {stoppingText(env.stoppingSince, null)}
            {env.stopResentAt && <span data-testid="run-stop-resent"> {resentText(env.stopResentAt)}</span>}
          </p>
        )}
        {!live && !problem && env.stoppedAt && (
          <p className="text-xs text-muted" data-testid="run-stopped">
            {env.state === 'failed' ? 'Failed' : 'Stopped'} {untilText(env.stoppedAt)}
            {env.stopTimedOut
              ? ` (${RUN_STOP_TIMEOUT_REASON})`
              : env.stopCause || (env.stopReason && env.stopReason !== 'stopped')
                ? ` (${stopCauseText(env.stopCause, env.stopReason, { idleMinutes: env.idleMinutes })})`
                : ''}
            .
          </p>
        )}
        {live && remote && ports.length > 0 && (
          <p className="text-xs text-muted" data-testid="run-ssh-hint">
            The links point at localhost on {env.workstationName}. From another machine, forward the ports:{' '}
            <code className="font-mono">
              ssh {ports.map((p) => `-L ${p}:localhost:${p}`).join(' ')} &lt;user&gt;@&lt;
              {env.workstationName}&gt;
            </code>
          </p>
        )}

        {(live || env.servicesStatus.length > 0) && (
          <div>
            <Button
              size="sm"
              variant="ghost"
              data-testid="run-logs-toggle"
              onClick={() => setLogs((v) => !v)}
            >
              {logs ? 'Hide logs' : 'Logs'}
            </Button>
            {logs && <RunLogs envId={env.id} services={env.servicesStatus.map((s) => s.name)} />}
          </div>
        )}
        <ErrorBox error={stop.error ?? extend.error ?? restart.error ?? retry.error ?? dismiss.error} />
      </div>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Stop this environment?"
        description={`The services of ${env.sources.map((s) => s.repoName).join(', ')} stop. A manual environment keeps its run worktrees for a day, so a Restart is quick; after that they are removed.`}
        confirmLabel="Stop"
        tone="danger"
        onConfirm={() => stop.mutate(env.id, { onSuccess: () => setConfirm(false) })}
        pending={stop.isPending}
      />
    </Panel>
  );
}

/** The environments of a card, project or workstation, newest first. */
export function RunList({ envs, showProject = false }: { envs: RunEnvironmentDto[]; showProject?: boolean }) {
  return (
    <div className="flex flex-col gap-3" data-testid="run-list">
      {envs.map((e) => (
        <RunPanel key={e.id} env={e} showProject={showProject} />
      ))}
    </div>
  );
}
