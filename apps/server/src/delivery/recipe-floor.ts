import type { Recipe, RecipeEnv } from '@aom/shared';
import { type Queryable, rows } from '../db/sql.ts';
import { environmentRoles } from './environments.ts';

/** Why approving an observed recipe stays the owner's (GW2-07 section 5: production, who may release, gates, secrets). */
export type RecipeFloorReason =
  | 'first_approval'
  | 'production'
  | 'released_by'
  | 'gate'
  | 'secrets'
  | 'outside_sandbox'
  | 'shared_file';

interface FileRef {
  path: string;
  sha256: string;
  mode: string;
}

export interface RecipeFloorInput {
  approved_hash?: unknown;
  approved_parsed?: unknown;
  parsed?: unknown;
  approved_files?: unknown;
  files?: unknown;
}

export interface RecipeFloorWorld {
  /** Lower-case names of the project's deploy targets that are not production: any other target name counts as production. */
  testTargets: ReadonlySet<string>;
  /** Names of the environments in the `live` role. */
  liveEnvs: ReadonlySet<string>;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The reasons that keep approving the observed recipe with the owner (empty: Ada may decide it). Pure: the caller passes
 * which targets are known test targets. An unknown target name counts as production, and so does an environment in the live role.
 */
export function recipeOwnerOnly(row: RecipeFloorInput, world: RecipeFloorWorld): RecipeFloorReason[] {
  const out = new Set<RecipeFloorReason>();
  if (!row.approved_hash) out.add('first_approval');
  const before = new Map(
    ((row.approved_parsed as Recipe | null)?.environments ?? []).map((e) => [e.name, e]),
  );
  const after = new Map(((row.parsed as Recipe | null)?.environments ?? []).map((e) => [e.name, e]));
  const isProduction = (e: RecipeEnv | undefined): boolean =>
    !!e &&
    (world.liveEnvs.has(e.name) ||
      e.targets.length === 0 ||
      e.targets.some((t) => !world.testTargets.has(t.toLowerCase())));
  const touched = new Set<string>();
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const o = before.get(name);
    const e = after.get(name);
    if (same(o, e)) continue;
    touched.add(`scripts/${name}.sh`);
    if (isProduction(o) || isProduction(e)) out.add('production');
    if (!e) continue;
    if (!o) {
      if (e.releasedBy !== 'owner') out.add('released_by');
      if (e.gate !== 'none') out.add('gate');
      if (e.secrets.length || e.envFile) out.add('secrets');
      if (e.docker) out.add('outside_sandbox');
      continue;
    }
    if (!same(o.releasedBy, e.releasedBy)) out.add('released_by');
    if (!same(o.gate, e.gate)) out.add('gate');
    if (!same(o.secrets, e.secrets) || !same(o.envFile, e.envFile)) out.add('secrets');
    if (e.docker && !o.docker) out.add('outside_sandbox');
  }
  // A file that is not one environment's own script can change what production runs (a shared helper).
  const own = new Set([...before.keys(), ...after.keys()].map((n) => `scripts/${n}.sh`));
  const oldF = new Map(((row.approved_files ?? []) as FileRef[]).map((f) => [f.path, f]));
  const newF = new Map(((row.files ?? []) as FileRef[]).map((f) => [f.path, f]));
  for (const path of new Set([...oldF.keys(), ...newF.keys()])) {
    if (path === 'setup.json' || path === 'recipe.yaml') continue;
    const o = oldF.get(path);
    const n = newF.get(path);
    if (o && n && o.sha256 === n.sha256 && o.mode === n.mode) continue;
    if (own.has(path)) {
      // an environment's own script: production when that environment is (the diff above only saw its entry)
      const name = path.slice('scripts/'.length, -'.sh'.length);
      if (isProduction(before.get(name)) || isProduction(after.get(name))) out.add('production');
      continue;
    }
    out.add('shared_file');
  }
  return [...out];
}

/** Loads which targets are production and which environments are live for the project. */
export async function recipeFloorWorld(db: Queryable, projectId: string): Promise<RecipeFloorWorld> {
  const targets = await rows(
    db,
    'SELECT name FROM deploy_targets WHERE project_id=$1 AND removed_at IS NULL AND NOT production',
    [projectId],
  );
  const roles = await environmentRoles(db, projectId);
  return {
    testTargets: new Set(targets.map((t) => String(t.name).toLowerCase())),
    liveEnvs: new Set(roles.filter((r) => r.role === 'live' || r.production).map((r) => r.name)),
  };
}
