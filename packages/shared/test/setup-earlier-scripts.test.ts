import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  compileSetup,
  type DeliverySetup,
  earlierScriptsOf,
  reservedBuildArgReason,
  reservedNameIssues,
  type SetupEnv,
} from '../src/index.ts';
import { FIRST_ADOPTER } from './setup-fixtures.ts';

type Env = Record<string, unknown> & { app: Record<string, unknown>; steps: Array<{ kind: string }> };

const BUILD = {
  target: 'runtime',
  args: [
    { name: 'RUNNER_RELEASE', value: 'own-key' },
    { name: 'AOM_RUNNER_RELEASE_PUBKEY', secret: 'UAT_RUNNER_PUBKEY' },
  ],
};

/** The first adopter; `edit` changes its environments [uat (this computer), production (server, builds here)]. */
function adopter(edit: (uat: Env, production: Env) => void = () => {}) {
  const s = FIRST_ADOPTER() as unknown as { environments: Env[] };
  const [u, p] = s.environments as [Env, Env];
  edit(u, p);
  return s;
}

function compiled(input: unknown, opts: Parameters<typeof compileSetup>[1] = {}) {
  const r = compileSetup(input, opts);
  if (!r.ok) throw new Error(r.issues.join('; '));
  return r;
}

const envOf = (setup: DeliverySetup, name: string) =>
  setup.environments.find((e) => e.name === name) as SetupEnv;

const GOLDEN = readFileSync(new URL('./fixtures/setup/ssh-build-args-earlier.sh', import.meta.url), 'utf8');

const LOCAL_GOLDEN = readFileSync(
  new URL('./fixtures/setup/local-no-companions-earlier.sh', import.meta.url),
  'utf8',
);

const STRICT_GOLDEN = readFileSync(
  new URL('./fixtures/setup/local-strict-companions-earlier.sh', import.meta.url),
  'utf8',
);

/** The this-computer script as it was before one-time jobs ran once for each new version (the first adopter's uat.sh). */
const ONCE_EVER_GOLDEN = readFileSync(
  new URL('./fixtures/setup/local-once-ever-jobs-earlier.sh', import.meta.url),
  'utf8',
);

describe('earlierScriptsOf', () => {
  it('reproduces, byte for byte, what the earlier generator wrote for a server that builds here with build settings', () => {
    const r = compiled(adopter((_, p) => (p.app = { ...p.app, build: BUILD })));
    const earlier = earlierScriptsOf(r.setup, envOf(r.setup, 'production'));
    expect(earlier).toHaveLength(1);
    expect(earlier[0]).toBe(GOLDEN);
    // and the current script is different, so the two can be told apart
    const now = r.files.find((f) => f.path === 'scripts/production.sh')?.content;
    expect(now).not.toBe(GOLDEN);
  });

  it('is empty for a server without build settings', () => {
    const r = compiled(adopter());
    expect(earlierScriptsOf(r.setup, envOf(r.setup, 'production'))).toEqual([]);
  });

  it('gives, byte for byte, the scripts from before companions, before one-time services and before one-time jobs for an environment on this computer', () => {
    const r = compiled(adopter());
    const earlier = earlierScriptsOf(r.setup, envOf(r.setup, 'uat'));
    expect(earlier).toEqual([LOCAL_GOLDEN, STRICT_GOLDEN, ONCE_EVER_GOLDEN]);
    const now = r.files.find((f) => f.path === 'scripts/uat.sh')?.content;
    expect(now).not.toBe(LOCAL_GOLDEN);
    expect(now).not.toBe(STRICT_GOLDEN);
    expect(now).not.toBe(ONCE_EVER_GOLDEN);
  });

  it('gives the strict companion script and the one from before one-time jobs for a this-computer environment that lists its companions', () => {
    const r = compiled(
      adopter((u) => {
        const up = u.steps.find((s) => s.kind === 'compose_up_local') as Record<string, unknown>;
        up.companions = ['caddy', 'migrate'];
      }),
    );
    const earlier = earlierScriptsOf(r.setup, envOf(r.setup, 'uat'));
    expect(earlier).toHaveLength(2);
    // before one-time jobs: a listed one-time service ran until it had succeeded once, after the app was up
    const onceEver = earlier[1] as string;
    expect(onceEver).toContain("  for s in 'caddy' 'migrate'; do");
    expect(onceEver).toContain('    companion_ok "$s" || missing_cs+=("$s")');
    expect(onceEver).not.toContain('run_job');
    // apart from the list (and the default set's one-time skip), it is the script that release wrote without a list
    expect(onceEver).toBe(
      ONCE_EVER_GOLDEN.replace('  for s in $(dc config --services); do', "  for s in 'caddy' 'migrate'; do").replace(
        '    ! is_one_shot "$s" || continue\n',
        '',
      ),
    );
    const now = r.files.find((f) => f.path === 'scripts/uat.sh')?.content;
    expect(earlier[0]).not.toBe(now);
    expect(earlier[0]).toContain("  for s in 'caddy' 'migrate'; do");
    expect(earlier[0]).toContain('    svc_running "$s" || missing_cs+=("$s")');
    expect(earlier[0]).not.toContain('ONE_SHOT');
    // apart from the one-time service lines, the strict script is the one the earlier release wrote without a list
    const withoutList = STRICT_GOLDEN.replace(
      '  for s in $(dc config --services); do',
      "  for s in 'caddy' 'migrate'; do",
    );
    expect(earlier[0]).toBe(withoutList);
  });

  it('is empty when the environment copies the signed runner release (that step came with the current script)', () => {
    const r = compiled(adopter((_, p) => (p.app = { ...p.app, build: BUILD })));
    const env = envOf(r.setup, 'production');
    const withCopy = {
      ...env,
      steps: [{ kind: 'copy_runner_release' }, ...env.steps],
    } as unknown as SetupEnv;
    expect(earlierScriptsOf(r.setup, withCopy)).toEqual([]);
  });

  it('is empty for custom, direct and own-script environments', () => {
    const r = compiled(adopter((_, p) => (p.app = { ...p.app, build: BUILD })));
    const env = envOf(r.setup, 'production');
    expect(earlierScriptsOf(r.setup, { ...env, mode: 'custom' } as SetupEnv)).toEqual([]);
    expect(earlierScriptsOf(r.setup, { ...env, runtime: 'direct' } as SetupEnv)).toEqual([]);
    expect(
      earlierScriptsOf(r.setup, { ...env, ownScript: { path: 'deploy/x.sh' } } as unknown as SetupEnv),
    ).toEqual([]);
  });
});

describe('reserved secret names', () => {
  const issuesOf = (input: unknown) => {
    const r = compileSetup(input);
    return r.ok ? [] : r.issues;
  };

  it('refuses every environment secret with a reserved name, naming the secret and why', () => {
    const issues = issuesOf(
      adopter((_, p) => {
        p.secrets = ['DOCKER_HOST', 'COMPOSE_FILE', 'TAG', 'API_TOKEN'];
      }),
    );
    expect(issues).toEqual(
      ['DOCKER_HOST', 'COMPOSE_FILE', 'TAG'].map(
        (n) => `production: the secret ${n} cannot be used: ${reservedBuildArgReason(n)}. Rename the secret.`,
      ),
    );
  });

  it('accepts ordinary secret names', () => {
    expect(issuesOf(adopter((_, p) => (p.secrets = ['API_TOKEN', 'DEPLOY_KEY'])))).toEqual([]);
  });

  it('checks the secrets of a hand-written (custom) environment too', () => {
    const r = compiled(adopter());
    const env = { ...envOf(r.setup, 'production'), mode: 'custom', secrets: ['PATH'] } as SetupEnv;
    expect(reservedNameIssues(env)).toEqual([
      `production: the secret PATH cannot be used: ${reservedBuildArgReason('PATH')}. Rename the secret.`,
    ]);
  });

  it('reports a secret that a build argument reads once, with the build argument', () => {
    const issues = issuesOf(
      adopter((_, p) => {
        p.app = { ...p.app, build: { args: [{ name: 'PUBKEY', secret: 'DOCKER_CONFIG' }] } };
        p.secrets = ['DOCKER_CONFIG'];
      }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('the build argument PUBKEY of "app" reads the secret DOCKER_CONFIG');
  });

  it('still refuses reserved build argument names', () => {
    const issues = issuesOf(
      adopter((_, p) => (p.app = { ...p.app, build: { args: [{ name: 'PATH', value: 'x' }] } })),
    );
    expect(issues).toEqual([
      `production: the build argument PATH of "app" cannot be used: ${reservedBuildArgReason('PATH')}. Rename the argument.`,
    ]);
  });

  it('skipNameChecks compiles such a setup (classifying the scripts on disk only)', () => {
    const input = adopter((_, p) => (p.secrets = ['DOCKER_HOST']));
    expect(compileSetup(input).ok).toBe(false);
    expect(compileSetup(input, { skipNameChecks: true }).ok).toBe(true);
  });
});
