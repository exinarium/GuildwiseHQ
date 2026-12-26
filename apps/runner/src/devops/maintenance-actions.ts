import type { MaintenanceRemoval, MaintenanceSweep } from './containers.ts';

/**
 * The plain words and the parameters of the two DevOps verbs of the maintenance permission: `aom maintenance containers`
 * (leftover test containers) and `aom maintenance ci-rerun`. The runner checks the permission before either one.
 */

export const MAINTENANCE_CONTAINERS_OFF =
  'The maintenance permission is off on this computer, so DevOps cannot remove leftover test containers. The owner can switch it on in Settings.';

export const MAINTENANCE_CI_OFF =
  'The maintenance permission is off on this computer, so DevOps cannot re-run CI. The owner can switch it on in Settings.';

export const MAINTENANCE_DEVOPS_ONLY = 'only a DevOps request shift uses the maintenance permission';

/** The DevOps log line of one removal (name, image and age only). */
export function maintenanceRemovalText(r: MaintenanceRemoval): string {
  const days = r.ageDays === 1 ? '1 day' : `${r.ageDays} days`;
  return r.ok
    ? `removed leftover test container ${r.name} (${r.image}, ${days} old)`
    : `could not remove leftover test container ${r.name}: ${(r.error ?? 'failed').slice(0, 200)}`;
}

/** The summary line of a sweep. */
export function maintenanceSweepLine(s: MaintenanceSweep, dryRun = false): string {
  const ok = s.removed.filter((r) => r.ok).length;
  const failed = s.removed.length - ok;
  const noun = (n: number) => (n === 1 ? 'leftover test container' : 'leftover test containers');
  const head = dryRun
    ? `Maintenance permission: would remove ${ok} ${noun(ok)}.`
    : `Maintenance permission: removed ${ok} ${noun(ok)}.`;
  return [
    head,
    ...(failed ? [`${failed} could not be removed.`] : []),
    ...(s.refused ? [`Stopped: ${s.refused}.`] : []),
  ].join(' ');
}

export type CiRerunTarget =
  | { kind: 'card'; card: string }
  | { kind: 'env'; env: string; project?: string }
  | { kind: 'repo'; repo: string; project?: string; commit?: string; branch?: string };

const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined;

/** The target of `aom maintenance ci-rerun`: exactly one of a card, an environment or a repository. */
export function ciRerunTarget(params: Record<string, unknown>): CiRerunTarget | { error: string } {
  const card = str(params.card, 40);
  const env = str(params.env, 100);
  const repo = str(params.repo, 200);
  const project = str(params.project, 40);
  const commit = str(params.commit, 40);
  const branch = str(params.branch, 250);
  const usage =
    'usage: aom maintenance ci-rerun (--card <REF> | --env <env> [--project <KEY>] | --repo <name> [--project <KEY>] [--commit <sha> | --branch <name>])';
  if ([card, env, repo].filter(Boolean).length !== 1) return { error: usage };
  if (commit && !/^[0-9a-f]{40}$/i.test(commit)) return { error: '--commit takes a full 40-character sha' };
  if (commit && branch) return { error: usage };
  if (card) return { kind: 'card', card };
  if (env) return { kind: 'env', env, ...(project ? { project } : {}) };
  return {
    kind: 'repo',
    repo: repo as string,
    ...(project ? { project } : {}),
    ...(commit ? { commit: commit.toLowerCase() } : {}),
    ...(branch ? { branch } : {}),
  };
}

export function ciRerunTargetText(t: CiRerunTarget): string {
  if (t.kind === 'card') return `card ${t.card}`;
  if (t.kind === 'env') return `environment ${t.project ? `${t.project}/` : ''}${t.env}`;
  return `repository ${t.project ? `${t.project}/` : ''}${t.repo}${t.commit ? ` at ${t.commit.slice(0, 7)}` : t.branch ? ` on ${t.branch}` : ''}`;
}
