import { basename, isAbsolute, relative } from 'node:path';
import { LABEL, REQUEST_LABEL } from '../box/docker-proxy.js';
import {
  type ContainerLog,
  type DockerCall,
  type ListedContainer,
  listContainers,
  type Removal,
  removeContainer,
} from '../devops/containers.js';

/**
 * The Docker containers of a run (test) environment. Containers the run manager launches carry the labels below; older
 * ones are recognised by facts the runner recorded for the environment (compose working folder, its DevOps request, an
 * exact `--name` of one of its commands). Never by a name prefix.
 */

export const RUN_ENV_LABEL = 'guildwise.run.env';
export const RUN_RUNNER_LABEL = 'guildwise.run.runner';
export const RUN_CARD_LABEL = 'guildwise.run.card';
const COMPOSE_DIR_LABEL = 'com.docker.compose.project.working_dir';
/** How far a legacy name match may lie outside the environment's lifetime. */
const NAME_WINDOW_MS = 60_000;

const DOCKER_BINS = new Set(['docker', 'podman']);
/** Global flags that take a separate value (`docker --context x run`). */
const GLOBAL_WITH_VALUE = new Set([
  '-H',
  '--host',
  '-c',
  '--context',
  '--config',
  '-l',
  '--log-level',
  '--tlscacert',
  '--tlscert',
  '--tlskey',
]);

/** Index of the first argument after `run`/`create` (also `container run|create`), or -1 when it is no such command. */
function runArgsAt(argv: string[]): number {
  if (!DOCKER_BINS.has(basename(argv[0] ?? ''))) return -1;
  let i = 1;
  while (i < argv.length) {
    const a = argv[i] as string;
    if (!a.startsWith('-')) break;
    if (GLOBAL_WITH_VALUE.has(a)) i += 2;
    else i += 1;
  }
  if (argv[i] === 'container') i += 1;
  const sub = argv[i];
  return sub === 'run' || sub === 'create' ? i + 1 : -1;
}

/** `docker|podman [global opts] (run|create|container run|container create) …` with labels inserted right after the
 *  subcommand; any other argv (compose, exec, build, ps, a shell) comes back unchanged. */
export function withRunLabels(argv: string[], labels: Record<string, string>): string[] {
  const at = runArgsAt(argv);
  if (at < 0) return argv;
  const extra = Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
  return [...argv.slice(0, at), ...extra, ...argv.slice(at)];
}

/** Exact `--name X` / `--name=X` values of docker run/create argv (empty for anything else). */
export function dockerNames(argv: string[]): string[] {
  const at = runArgsAt(argv);
  if (at < 0) return [];
  const out: string[] = [];
  for (let i = at; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--name' && argv[i + 1]) out.push(argv[++i] as string);
    else if (a.startsWith('--name=') && a.length > 7) out.push(a.slice(7));
  }
  return out;
}

export interface RunOwner {
  envId: string;
  createdAt: number;
  endedAt?: number;
  /** The environment's run worktree paths (compose projects started inside them belong to it). */
  worktrees: string[];
  /** Exact container names from its recorded docker run/create commands. */
  names: string[];
  requestId?: string | null;
  cardRef?: string;
}

export type OwnedBy = 'label' | 'compose' | 'request' | 'name';

const inside = (dir: string, root: string): boolean => {
  const r = relative(root, dir);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

/** Whether a container is a recipe test service, a CI service or another runner's: never a run environment's. */
function foreign(c: ListedContainer, instance: string): boolean {
  const runRunner = c.labels[RUN_RUNNER_LABEL];
  if (runRunner !== undefined && runRunner !== instance) return true;
  const runner = c.labels[LABEL];
  if (runner !== undefined && runner !== instance) return true;
  return !!(c.labels['guildwise.project'] || c.labels['guildwise.role']);
}

/** The run environment (of `owners`) a container belongs to, and how that was found; null when none. */
export function ownerOf(
  c: ListedContainer,
  owners: RunOwner[],
  instance: string,
): { owner: RunOwner; by: OwnedBy } | null {
  if (foreign(c, instance)) return null;
  const envLabel = c.labels[RUN_ENV_LABEL];
  if (envLabel && c.labels[RUN_RUNNER_LABEL] === instance) {
    const o = owners.find((x) => x.envId === envLabel);
    return o ? { owner: o, by: 'label' } : null;
  }
  const dir = c.labels[COMPOSE_DIR_LABEL];
  if (dir) {
    const o = owners.find((x) => x.worktrees.some((w) => w && inside(dir, w)));
    if (o) return { owner: o, by: 'compose' };
  }
  const req = c.labels[LABEL] === instance ? c.labels[REQUEST_LABEL] : undefined;
  if (req) {
    const o = owners.find((x) => x.requestId === req);
    return o ? { owner: o, by: 'request' } : null;
  }
  for (const o of owners) {
    if (!o.names.includes(c.name)) continue;
    const from = o.createdAt - NAME_WINDOW_MS;
    const to = (o.endedAt ?? Date.now()) + NAME_WINDOW_MS;
    if (c.createdAt >= from && c.createdAt <= to) return { owner: o, by: 'name' };
  }
  return null;
}

export interface RunContainersResult {
  removed: Removal[];
  failed: Removal[];
  listError?: string;
}

/**
 * Lists the daemon's containers once, picks the environment's own and removes each (stop, then force-remove with its
 * anonymous volumes; already gone counts as success). Containers found through a DevOps request that is still active
 * are left to that request's own teardown. Never throws.
 */
export async function removeRunContainers(
  api: DockerCall,
  owner: RunOwner,
  o: { instance: string; log: ContainerLog; activeRequest?: (id: string) => boolean; reason?: string },
): Promise<RunContainersResult> {
  const out: RunContainersResult = { removed: [], failed: [] };
  let all: ListedContainer[];
  try {
    all = await listContainers(api, 'all=true');
  } catch (e) {
    out.listError = e instanceof Error ? e.message : String(e);
    return out;
  }
  for (const c of all) {
    const own = ownerOf(c, [owner], o.instance);
    if (!own) continue;
    if (own.by === 'request' && owner.requestId && o.activeRequest?.(owner.requestId)) continue;
    const r = await removeContainer(
      api,
      c,
      c.labels[REQUEST_LABEL],
      o.reason ?? `its test environment ${owner.envId.slice(0, 8)} stopped`,
      {
        instance: o.instance,
        now: Date.now,
        log: o.log,
      },
    );
    (r.ok ? out.removed : out.failed).push(r);
  }
  return out;
}
