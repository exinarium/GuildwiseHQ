import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  RebaseErrorInfo,
  RunDockerOff,
  RunEndReason,
  RunEnvState,
  RunPlan,
  RunPurpose,
  RunService,
  RunSourceReason,
  RunServiceState,
  RunStopProblem,
  RunWaitingFor,
} from '@aom/shared';

/** What the runner keeps of a run environment, in `<data dir>/runs/<envId>/state.json` (survives a runner restart). */

export interface ServicePortState {
  name: string;
  port: number;
  wanted: number;
  url?: string;
}

export interface ServiceState {
  def: RunService;
  state: RunServiceState;
  ports: ServicePortState[];
  pid?: number;
  /** The kernel start time of `pid`: with the pid it identifies the process after a runner restart. */
  startTime?: string | null;
  restarts: number;
  exitCode?: number | null;
  lastError?: string;
  health: 'unknown' | 'passing' | 'failing' | 'none';
  everHealthy: boolean;
  startedAt?: number;
  /** Where it runs: the service sandbox, outside it because of Docker, or no sandbox at all (see `RunServiceStatus`). */
  sandbox: 'sandboxed' | 'docker' | 'off';
}

export interface StepState {
  name: string;
  repoId: string;
  cwd: string;
  cmd: string[];
  timeoutSec: number;
  when: string;
  status: 'running' | 'ok' | 'failed';
  /** A replayed step that its `when` rule skipped. */
  skipped?: boolean;
  sandbox?: 'sandboxed' | 'docker' | 'off';
  exitCode?: number | null;
  startedAt: number;
  finishedAt?: number;
  logFile: string;
}

export interface SourceState {
  repoId: string;
  name: string;
  remoteUrlNormalized: string;
  branch: string;
  projectPath?: string;
  /** The run worktree (a directory of its own; detached HEAD, no branch created). */
  path: string;
  /** The user's own clone the worktree was cut from (the folders above it are searched for build guides). */
  clonePath?: string;
  commit: string | null;
  /** Initialising the submodules of the run worktree failed: the end of the message. */
  submoduleWarning?: string;
  /** Why it runs at `commit` (test environments of a card; absent for manual environments). */
  reason?: RunSourceReason;
}

export interface EnvState {
  envId: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  purpose: RunPurpose;
  requestId: string | null;
  sources: SourceState[];
  /**
   * A test environment of a card: the card's repository. A repository that is a submodule of it runs at the commit the
   * card's commit pins, also after "Update & restart". Absent: manual environments and older starts.
   */
  cardRepo?: { repoId: string; baseBranch: string };
  wanted: string[];
  portRange: { from: number; to: number };
  ttlAt: string;
  allowDocker: boolean;
  /** Why Docker is not allowed (the switches that are off). Absent on environments saved by an older runner. */
  dockerOff?: RunDockerOff[];
  /** The project's "Build guide" setting: absolute paths that replace the discovery of BUILD.md. */
  buildGuides?: string[];
  state: RunEnvState;
  activity?: string;
  error?: string;
  endReason?: RunEndReason;
  /** The final state was sent to the server (an unsent one is resent after the next welcome). */
  reportedFinal: boolean;
  services: ServiceState[];
  steps: StepState[];
  readyAt?: number;
  notes?: string;
  buildHash?: string;
  createdAt: number;
  endedAt?: number;
  /** The plan this environment runs from (replayed, or saved by `aom run ready`): what Restart starts again. */
  plan?: RunPlan;
  planId?: string;
  /** The plan is being replayed (start, restart): `aom run` waits, and a runner restart in between counts as a failure. */
  replaying?: boolean;
  /** A stopped manual environment keeps its run worktrees until then (Restart revives it). */
  keptUntil?: number;
  /** The environment's private /tmp (the services' HOME lives in it). */
  runTmp?: string;
  /** A test environment whose card branch conflicted with its base branch while rebasing (the files). */
  rebaseConflictFiles?: string[];
  /** A test environment whose card branch could not be rebased for a reason other than a conflict (git's error). */
  rebaseError?: RebaseErrorInfo;
  /** The services were stopped but these ports are still held: reported as failed, never as stopped, until they free. */
  stopProblem?: RunStopProblem;
  /** The card this environment is for (its ref), for the waiting text of other environments. */
  cardRef?: string;
  /** Ports reserved before the setup steps ran (`<service>/<port name>` lower case): what bringUp uses. */
  reserved?: Record<string, number>;
  /** While `queued`: the environment (or process) whose fixed port this one waits for. */
  waitingFor?: RunWaitingFor;
  queuedAt?: number;
}

export const LIVE_ENV_STATES: readonly RunEnvState[] = [
  'requested',
  'preparing',
  'queued',
  'starting',
  'healthy',
  'degraded',
  'stopping',
];
export const isLiveEnv = (e: Pick<EnvState, 'state'>): boolean => LIVE_ENV_STATES.includes(e.state);

export class RunStore {
  constructor(private readonly root: string) {}

  dir(envId: string): string {
    return join(this.root, envId);
  }

  ensureDir(envId: string): string {
    const d = this.dir(envId);
    mkdirSync(join(d, 'steps'), { recursive: true, mode: 0o700 });
    return d;
  }

  save(env: EnvState): void {
    const d = this.ensureDir(env.envId);
    const tmp = join(d, `state.json.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(env), { mode: 0o600 });
    renameSync(tmp, join(d, 'state.json'));
  }

  loadAll(): EnvState[] {
    if (!existsSync(this.root)) return [];
    const out: EnvState[] = [];
    for (const id of readdirSync(this.root)) {
      try {
        const env = JSON.parse(readFileSync(join(this.root, id, 'state.json'), 'utf8')) as EnvState;
        if (env && typeof env.envId === 'string') out.push(env);
      } catch {
        // not an environment folder, or a corrupt file
      }
    }
    return out;
  }

  remove(envId: string): void {
    rmSync(this.dir(envId), { recursive: true, force: true });
  }
}
