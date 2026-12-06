import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildCommandLines,
  compileSetup,
  DeliverySetupSchema,
  lintRecipe,
  OWN_SCRIPT_ENV_NAMES,
  ownScriptPathProblem,
  ownScriptPreview,
  ownScriptRefusalText,
  parseRecipe,
  type SetupEnv,
} from '../src/index.ts';
import { FIRST_ADOPTER } from './setup-fixtures.ts';

type Env = Record<string, unknown> & { app: Record<string, unknown>; steps: Array<{ kind: string }> };

const SHA = 'a'.repeat(64);
const OWN = {
  path: 'deploy/gwp/deploy-uat.sh',
  sha256: SHA,
  args: ['--env', 'uat'],
  services: ['video-worker'],
};

/** The first adopter whose uat environment runs its own script (the database backup stays). */
function withOwn(own: Record<string, unknown> = OWN, patch: Record<string, unknown> = {}) {
  const s = FIRST_ADOPTER() as unknown as { environments: Env[] };
  const u = s.environments[0] as Env;
  u.steps = u.steps.filter((x) => x.kind === 'db_backup');
  Object.assign(u, { ownScript: own }, patch);
  return s;
}

const compile = (input: unknown) => {
  const r = compileSetup(input);
  if (!r.ok) throw new Error(r.issues.join('; '));
  return r;
};
const fileOf = (r: ReturnType<typeof compile>, path: string) =>
  (r.files.find((f) => f.path === path) as { content: string }).content;
const issues = (input: unknown) => {
  const r = compileSetup(input);
  return r.ok ? [] : r.issues;
};

describe('own deploy script: the model', () => {
  it('a setup without it has no ownScript key after parsing and compiles as before', () => {
    const r = DeliverySetupSchema.parse(FIRST_ADOPTER());
    for (const e of r.environments) expect('ownScript' in e).toBe(false);
    const c = compile(FIRST_ADOPTER());
    expect(fileOf(c, 'recipe.yaml')).not.toContain('ownScript');
    expect(fileOf(c, 'scripts/uat.sh')).not.toContain('OWN_SHA256');
  });

  it('parses, with defaults for args and services', () => {
    const r = DeliverySetupSchema.parse(withOwn({ path: OWN.path, sha256: SHA }));
    expect(r.environments[0]?.ownScript).toEqual({ path: OWN.path, sha256: SHA, args: [], services: [] });
  });

  it.each([
    ['/abs/x.sh'],
    ['../x.sh'],
    ['a/../b.sh'],
    ['.git/x.sh'],
    ['.claude/x.sh'],
    ['a/.hidden/x.sh'],
    ['a//b.sh'],
    ['a b.sh'],
  ])('refuses the path %s', (path) => {
    expect(issues(withOwn({ ...OWN, path })).length).toBeGreaterThan(0);
  });

  it('refuses a bad sha and an argument with shell characters', () => {
    expect(issues(withOwn({ ...OWN, sha256: 'ABC' })).length).toBeGreaterThan(0);
    expect(issues(withOwn({ ...OWN, args: ['$(id)'] })).length).toBeGreaterThan(0);
    expect(issues(withOwn({ ...OWN, args: ["a'b"] })).length).toBeGreaterThan(0);
  });

  it('a script inside the delivery folder of the project is refused', () => {
    expect(ownScriptPathProblem('projects/gwp/delivery/scripts/x.sh', 'projects/gwp')).toMatch(/delivery/);
    expect(ownScriptPathProblem('deploy/gwp/deploy-uat.sh', 'projects/gwp')).toBeNull();
    expect(ownScriptPathProblem('../x', 'projects/gwp')).not.toBeNull();
  });

  it('is for Docker on this computer only, with no steps but the database backup and no build settings', () => {
    const ssh = FIRST_ADOPTER() as unknown as { environments: Env[] };
    Object.assign(ssh.environments[1] as Env, { ownScript: OWN });
    expect(issues(ssh).join(' ')).toMatch(/Docker on this computer/);
    expect(issues(withOwn(OWN, { runtime: 'direct' })).join(' ')).toMatch(/Docker on this computer/);
    const withUp = withOwn();
    (withUp.environments[0] as Env).steps.push({ kind: 'compose_up_local' });
    expect(issues(withUp).join(' ')).toMatch(/remove the step "compose_up_local"/);
    const built = withOwn();
    (built.environments[0] as Env).app.build = { target: 'runtime' };
    expect(issues(built).join(' ')).toMatch(/Build settings belong/);
    expect(issues(withOwn({ ...OWN, services: ['app'] })).join(' ')).toMatch(/the app itself/);
  });
});

describe('own deploy script: the compiled files', () => {
  it('the recipe pins the path and the hash (only those)', () => {
    const r = compile(withOwn());
    const recipe = parseRecipe(fileOf(r, 'recipe.yaml'));
    expect(recipe.ok).toBe(true);
    if (!recipe.ok) return;
    expect(recipe.recipe.environments[0]?.ownScript).toEqual({ path: OWN.path, sha256: SHA });
    expect(recipe.recipe.environments[1]?.ownScript).toBeUndefined();
  });

  it('a new hash changes the approved hash', () => {
    const a = compile(withOwn()).hash;
    const b = compile(withOwn({ ...OWN, sha256: 'b'.repeat(64) })).hash;
    expect(a).not.toBe(b);
  });

  it('the wrapper: same lock, hash check, verified copy, rollback of both services, dry run without the script', () => {
    const r = compile(withOwn());
    const w = fileOf(r, 'scripts/uat.sh');
    const legacy = fileOf(compile(FIRST_ADOPTER()), 'scripts/uat.sh');
    const lockOf = (t: string) => t.split('\n').find((l) => l.includes('aom-deploy-') && l.includes('.lock'));
    expect(lockOf(w)).toBe(lockOf(legacy));
    expect(w).toContain(`OWN_SHA256='${SHA}'`);
    expect(w).toContain("OWN_ARGS=('--env' 'uat')");
    expect(w).toContain("ROLLBACK_SERVICES=('app' 'video-worker')");
    expect(w).toContain('script changed since approval, approve again ($OWN_PATH)');
    expect(w).toContain('Guildwise on this computer needs an update');
    expect(w).toContain('9>&- </dev/null');
    expect(w).toContain('rollback.yml');
    const dry = w.slice(w.indexOf('if [ "$DRY_RUN" = 1 ]; then\n  say "dry run: only checking'));
    const dryBlock = dry.slice(0, dry.indexOf('\nfi\n'));
    expect(dryBlock).toContain('exit 0');
    expect(dryBlock).not.toContain('"$OWN"');
    expect(w).not.toContain('set -x');
    expect(buildCommandLines(DeliverySetupSchema.parse(withOwn()).environments[0] as SetupEnv)).toEqual([]);
  });

  it('the wrapper passes bash -n, with and without arguments', () => {
    for (const own of [OWN, { path: OWN.path, sha256: SHA }]) {
      const w = fileOf(compile(withOwn(own)), 'scripts/uat.sh');
      const r = spawnSync('bash', ['-n'], { input: w });
      expect(r.status, r.stderr.toString()).toBe(0);
    }
  });
});

describe('own deploy script: preview, refusal and lint', () => {
  it('the preview lists the command, the variable names and masks the secrets', () => {
    const p = ownScriptPreview(OWN, 'app', ['UAT_RUNNER_PUBKEY']);
    expect(p.command).toBe(`"$AOM_DEPLOY_OWN_SCRIPT" '--env' 'uat'`);
    expect(p.env).toContain('UAT_RUNNER_PUBKEY=****');
    for (const n of OWN_SCRIPT_ENV_NAMES) expect(p.env).toContain(n);
    expect(p.rollbackServices).toEqual(['app', 'video-worker']);
  });

  it('refusal texts', () => {
    expect(ownScriptRefusalText(`script_changed:${OWN.path}`)).toBe(
      `script changed since approval, approve again (${OWN.path})`,
    );
    expect(ownScriptRefusalText(`script_missing:${OWN.path}`)).toMatch(/not in the vault any more/);
    expect(ownScriptRefusalText('hash_mismatch')).toBeNull();
  });

  it('lint: missing, changed, no shebang, a secret in it; fine when unchanged', () => {
    const recipe = parseRecipe(fileOf(compile(withOwn()), 'recipe.yaml'));
    if (!recipe.ok) throw new Error(recipe.error);
    const base = {
      recipe: recipe.recipe,
      files: [
        { path: 'scripts/uat.sh', mode: '755' as const },
        { path: 'scripts/production.sh', mode: '755' as const },
      ],
    };
    const codes = (ownScripts: Parameters<typeof lintRecipe>[0]['ownScripts']) =>
      lintRecipe({ ...base, ownScripts }).map((l) => l.code);
    expect(codes([{ path: OWN.path, sha256: SHA, shebang: true }])).toEqual([]);
    expect(codes([])).toEqual(['own_script_missing']);
    expect(codes([{ path: OWN.path, sha256: null }])).toEqual(['own_script_missing']);
    expect(codes([{ path: OWN.path, sha256: 'b'.repeat(64), shebang: true }])).toEqual([
      'own_script_changed',
    ]);
    expect(codes([{ path: OWN.path, sha256: SHA, shebang: false }])).toEqual(['own_script_no_shebang']);
    expect(codes([{ path: OWN.path, sha256: SHA, shebang: true, secret: 'a private key' }])).toEqual([
      'secret_in_file',
    ]);
    expect(lintRecipe(base).map((l) => l.code)).toEqual([]);
  });
});
