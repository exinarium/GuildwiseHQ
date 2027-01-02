import { BUILTIN_ROLES, COMMON_DENIED_SHELL, type RoleDefinition } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { definitionOwnerOnly } from '../src/commands/designer.ts';
import { type RecipeFloorWorld, recipeOwnerOnly } from '../src/delivery/recipe-floor.ts';
import { releaseDecision } from '../src/delivery/runs.ts';

/** The owner-only floor of GWP-490: production, who may release, gates and secrets never reach Ada. */

const env = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  targets: [`${name}-box`],
  script: `scripts/${name}.sh`,
  args: [],
  triggers: ['on_request'],
  timeoutSec: 3600,
  health: { kind: 'none', graceSec: 3 },
  secrets: [],
  docker: false,
  releasedBy: 'owner',
  gate: 'none',
  ...over,
});
const file = (path: string, sha256 = 'a') => ({ path, sha256, mode: '644' });
const world: RecipeFloorWorld = {
  testTargets: new Set(['staging-box', 'qa-box']),
  liveEnvs: new Set(['prod']),
};
const row = (before: unknown[], after: unknown[], fb = [file('scripts/staging.sh')], fa = fb) => ({
  approved_hash: 'h1',
  approved_parsed: { version: 1, environments: before },
  parsed: { version: 1, environments: after },
  approved_files: fb,
  files: fa,
});

describe('recipeOwnerOnly', () => {
  it('lets Ada decide a change of a test environment that touches nothing sensitive', () => {
    const r = row([env('staging')], [env('staging', { args: ['--fast'] })]);
    expect(recipeOwnerOnly(r, world)).toEqual([]);
    const own = row(
      [env('staging')],
      [env('staging')],
      [file('scripts/staging.sh')],
      [file('scripts/staging.sh', 'b')],
    );
    expect(recipeOwnerOnly(own, world)).toEqual([]);
  });

  it('keeps the first approval with the owner', () => {
    const r = { ...row([], [env('staging')]), approved_hash: null };
    expect(recipeOwnerOnly(r, world)).toContain('first_approval');
  });

  it('keeps production, an unknown target and a live environment with the owner', () => {
    expect(recipeOwnerOnly(row([env('prod')], [env('prod', { args: ['x'] })]), world)).toContain(
      'production',
    );
    expect(
      recipeOwnerOnly(row([env('staging')], [env('staging', { targets: ['mystery'] })]), world),
    ).toContain('production');
    expect(recipeOwnerOnly(row([env('staging')], [env('staging'), env('prod')]), world)).toContain(
      'production',
    );
    expect(recipeOwnerOnly(row([env('prod')], []), world)).toContain('production');
    // the script of a live environment is production too
    const live = row(
      [env('prod')],
      [env('prod')],
      [file('scripts/prod.sh')],
      [file('scripts/prod.sh', 'changed')],
    );
    expect(recipeOwnerOnly(live, world)).toContain('production');
  });

  it('keeps who may release, gates, secrets, the env file and docker with the owner', () => {
    const one = (over: Record<string, unknown>) =>
      recipeOwnerOnly(row([env('staging')], [env('staging', over)]), world);
    expect(one({ releasedBy: 'ceo' })).toContain('released_by');
    expect(one({ gate: 'strict' })).toContain('gate');
    expect(one({ secrets: ['API_KEY'] })).toContain('secrets');
    expect(one({ envFile: '/home/x/.env' })).toContain('secrets');
    expect(one({ docker: true })).toContain('outside_sandbox');
    const added = recipeOwnerOnly(
      row(
        [env('staging')],
        [env('staging'), env('qa', { releasedBy: 'auto', gate: 'strict', secrets: ['K'] })],
      ),
      world,
    );
    expect(added).toEqual(expect.arrayContaining(['released_by', 'gate', 'secrets']));
  });

  it('keeps a changed shared file with the owner', () => {
    const r = row([env('staging')], [env('staging')], [file('lib/common.sh')], [file('lib/common.sh', 'b')]);
    expect(recipeOwnerOnly(r, world)).toContain('shared_file');
  });
});

describe('definitionOwnerOnly', () => {
  const role = (over: Record<string, unknown>): RoleDefinition => {
    const base = BUILTIN_ROLES[0] as RoleDefinition;
    return {
      ...base,
      permissions: {
        ...base.permissions,
        deniedShellPatterns: [...COMMON_DENIED_SHELL],
        readOrgRepos: false,
        ...over,
      },
    } as RoleDefinition;
  };

  it('lets Ada decide a plain role', () => {
    expect(definitionOwnerOnly('role', role({}))).toEqual([]);
  });
  it('keeps a workflow, wide access and a missing shell denial with the owner', () => {
    expect(definitionOwnerOnly('workflow', {} as never)).toEqual(['workflow']);
    expect(definitionOwnerOnly('role', role({ readOrgRepos: true }))).toContain('wide_access');
    expect(definitionOwnerOnly('role', role({ deniedShellPatterns: [] }))).toContain('shell_denials');
  });
});

describe('releaseDecision for a test release handed to Ada', () => {
  const owned = { releasedBy: 'owner' as const };
  const ceo = (over: Record<string, unknown> = {}) =>
    ({ kind: 'ceo', id: 'a', name: 'Ada', involvement: 'release_test', ...over }) as never;

  it('releases a test environment when the flag is set', () => {
    expect(releaseDecision(owned, ceo(), false)).toMatchObject({ release: true });
  });
  it('waits for the owner without the flag, on an untrusted wake, for production and for a live environment', () => {
    const wait = { release: false, waitingFor: 'owner' };
    expect(releaseDecision(owned, ceo({ involvement: undefined }), false)).toEqual(wait);
    expect(releaseDecision(owned, ceo({ untrusted: true }), false)).toEqual(wait);
    expect(releaseDecision(owned, ceo(), true)).toEqual(wait);
    expect(releaseDecision(owned, ceo(), false, true)).toEqual(wait);
  });
});
