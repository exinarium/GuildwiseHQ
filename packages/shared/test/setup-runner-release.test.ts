import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  CheckoutSubdirSchema,
  compileEnvScript,
  compileSetup,
  DeliverySetupSchema,
  describeSetupStep,
  directEnv,
  parseSetup,
  RESERVED_NAME_PREFIXES,
  RESERVED_SCRIPT_NAMES,
  reservedBuildArgReason,
  type SetupEnv,
} from '../src/index.ts';
import { FIRST_ADOPTER } from './setup-fixtures.ts';

type Env = Record<string, unknown> & { app: Record<string, unknown>; steps: Array<Record<string, unknown>> };

const setupOf = (env: Env) => ({ environments: [env] });
const uat = () => FIRST_ADOPTER().environments[0] as unknown as Env;
const prod = () => FIRST_ADOPTER().environments[1] as unknown as Env;
const withSteps = (e: Env, steps: Array<Record<string, unknown>>): Env => ({ ...e, steps });
const copy = (dest?: string) =>
  dest === undefined ? { kind: 'copy_runner_release' } : { kind: 'copy_runner_release', dest };
const issues = (input: unknown) => {
  const r = compileSetup(input);
  return r.ok ? [] : r.issues;
};
const scriptOf = (input: unknown, name: string) => {
  const r = compileSetup(input);
  if (!r.ok) throw new Error(r.issues.join('; '));
  return (r.files.find((f) => f.path === `scripts/${name}.sh`) as { content: string }).content;
};

describe('copy_runner_release: the model and the shape rules', () => {
  it('parses with the default folder runner-release/', () => {
    const e = uat();
    const r = parseSetup(setupOf(withSteps(e, [copy(), ...e.steps])));
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.setup.environments[0]?.steps[0]).toEqual({
        kind: 'copy_runner_release',
        dest: 'runner-release/',
      });
  });

  it.each([['runner-release'], ['runner-release/'], ['build/runner-release/'], ['a.b_c-d']])(
    'accepts the folder %s',
    (dest) => {
      expect(CheckoutSubdirSchema.safeParse(dest).success).toBe(true);
    },
  );

  it.each([
    ['/abs', 'no leading /'],
    ['../x', "no '.' or '..'"],
    ['a/../b', "no '.' or '..'"],
    ['.', "no '.' or '..'"],
    ['.git/x', 'cannot be inside .git'],
    ['a//b', 'no leading /'],
    ['a b', 'no leading /'],
    ['', ''],
  ])('refuses the folder %j with a message', (dest, msg) => {
    const r = CheckoutSubdirSchema.safeParse(dest);
    expect(r.success).toBe(false);
    if (!r.success && msg) expect(r.error.issues.map((i) => i.message).join(' ')).toContain(msg);
    const e = uat();
    expect(parseSetup(setupOf(withSteps(e, [copy(dest), ...e.steps]))).ok).toBe(false);
  });

  it('refuses the step twice', () => {
    const e = uat();
    expect(issues(setupOf(withSteps(e, [copy(), copy(), ...e.steps])))).toContainEqual(
      expect.stringContaining('The step "copy_runner_release" appears twice.'),
    );
  });

  it('this computer: refuses the step after the restart or after the database updates', () => {
    const e = uat();
    const after = withSteps(e, [...e.steps, copy()]);
    expect(issues(setupOf(after)).join(' ')).toContain(
      'The signed release of the Guildwise app must be copied before the app is built.',
    );
    const run = withSteps(e, [
      ...e.steps.filter((s) => s.kind === 'db_backup'),
      { kind: 'compose_run', argv: ['migrate'] },
      copy(),
      ...e.steps.filter((s) => s.kind !== 'db_backup'),
    ]);
    expect(issues(setupOf(run)).join(' ')).toContain(
      'The signed release of the Guildwise app must be copied before the app is built.',
    );
  });

  it('a server: refuses the step after the build here', () => {
    const e = prod();
    const at = e.steps.findIndex((s) => s.kind === 'build_image_local');
    const steps = [...e.steps];
    steps.splice(at + 1, 0, copy());
    expect(issues(setupOf(withSteps(e, steps))).join(' ')).toContain(
      'The signed release of the Guildwise app must be copied before the app is built.',
    );
  });

  it('a server that builds the app itself: refused', () => {
    const e = prod();
    const steps = [
      copy(),
      { kind: 'ship_source_ssh' },
      { kind: 'build_image_server' },
      { kind: 'set_image_var' },
      { kind: 'compose_up_remote' },
    ];
    expect(issues(setupOf(withSteps(e, steps))).join(' ')).toContain(
      'A server that builds the app itself never gets it: choose Build here and copy it.',
    );
  });

  it('a server that only pulls from a registry: refused', () => {
    const e = prod();
    const steps = [
      copy(),
      { kind: 'pull_image_ssh' },
      { kind: 'set_image_var' },
      { kind: 'compose_up_remote' },
    ];
    const r = issues(
      setupOf({ ...withSteps(e, steps), app: { ...e.app, registry: 'registry.example.com' } }),
    );
    expect(r.join(' ')).toContain(
      'Copying the signed release of the Guildwise app needs the step that builds the image on this computer.',
    );
  });

  it('an app that runs directly: refused', () => {
    const d = directEnv({
      name: 'site',
      label: 'Site',
      target: 'site',
      hosting: 'this_computer',
      appDir: '/srv/site',
      manager: { kind: 'systemd', unit: 'site.service', scope: 'user', sudo: false },
      healthUrl: 'http://localhost:3000/',
    } as never) as unknown as Env;
    expect(issues(setupOf(withSteps(d, [copy(), ...d.steps]))).join(' ')).toContain(
      'The step "copy_runner_release" belongs to apps that run in Docker',
    );
  });

  it('describes the step in plain words', () => {
    const e = DeliverySetupSchema.parse(setupOf(uat())).environments[0] as SetupEnv;
    expect(describeSetupStep({ kind: 'copy_runner_release', dest: 'runner-release/' }, e)).toContain(
      'into runner-release/ of the approved version, before it is built',
    );
  });
});

describe('copy_runner_release: the scripts', () => {
  it('this computer and a server: the step is in the script before the build, and the script is valid bash', () => {
    const u = uat();
    const p = prod();
    const s = FIRST_ADOPTER() as unknown as { environments: Env[] };
    s.environments = [withSteps(u, [copy(), ...u.steps]), withSteps(p, [copy(), ...p.steps])];
    for (const [name, build] of [
      ['uat', 'up -d --build'],
      ['production', 'docker build -t "$TAG" "$CHECKOUT"'],
    ] as const) {
      const text = scriptOf(s, name);
      expect(text).toContain("RELEASE_TO='runner-release'");
      expect(text).toContain('RELEASE_FROM="${AOM_DEPLOY_RUNNER_RELEASE_DIR:-}"');
      expect(text.indexOf('RELEASE_FROM=')).toBeLessThan(text.indexOf(build));
      // The generated script keeps its wording: its hash marks a changed script as edited by hand.
      expect(text).toContain('step 1: no signed runner release was prepared for this deploy');
      expect(spawnSync('bash', ['-n'], { input: text }).status).toBe(0);
    }
  });

  it('a nested folder checks each parent folder', () => {
    const u = uat();
    const text = scriptOf(setupOf(withSteps(u, [copy('build/rr/'), ...u.steps])), 'uat');
    expect(text).toContain(`[ ! -L "$CHECKOUT"/'build' ]`);
    expect(text).toContain("RELEASE_TO='build/rr'");
  });

  it('a setup without the step has none of its lines', () => {
    const text = scriptOf(FIRST_ADOPTER(), 'uat');
    expect(text).not.toContain('RELEASE_FROM');
  });
});

describe('build argument names the scripts rely on', () => {
  const withArgs = (args: unknown[]) => {
    const e = uat();
    return setupOf({ ...e, app: { ...e.app, build: { args } } });
  };

  it.each([
    'TAG',
    'CHECKOUT',
    'PATH',
    'DOCKER_HOST',
    'SERVICE_2',
    'COMPOSE_FILE',
    'AOM_DEPLOY_X',
    'AOM_BA_1_1',
    ...RESERVED_SCRIPT_NAMES,
  ])('refuses %s as an argument name, naming it', (name) => {
    const r = issues(withArgs([{ name, value: 'secret-value' }]));
    expect(r).toHaveLength(1);
    expect(r[0]).toContain(`uat: the build argument ${name} of "app" cannot be used: `);
    expect(r[0]).toContain('Rename the argument.');
    expect(r[0]).not.toContain('secret-value');
  });

  it('refuses a reserved secret name read by an argument', () => {
    const r = issues(withArgs([{ name: 'PUBKEY', secret: 'DOCKER_HOST' }]));
    expect(r).toEqual([
      'uat: the build argument PUBKEY of "app" reads the secret DOCKER_HOST, which cannot be used: DOCKER_HOST tells Docker or Compose which engine, project or files to use. Rename the secret.',
    ]);
  });

  it('checks the other parts to rebuild too', () => {
    const e = uat();
    const r = issues(
      setupOf({
        ...e,
        app: {
          ...e.app,
          alsoRebuild: [
            { service: 'worker', imageName: 'w', build: { args: [{ name: 'IMAGE', value: 'x' }] } },
          ],
        },
      }),
    );
    expect(r.join(' ')).toContain('the build argument IMAGE of "worker" cannot be used');
  });

  it.each([
    'RUNNER_RELEASE',
    'AOM_RUNNER_RELEASE_PUBKEY',
    'BUILDKIT_INLINE_CACHE',
    'HTTP_PROXY',
    'tag',
    'NODE_ENV',
  ])('accepts %s', (name) => {
    expect(reservedBuildArgReason(name)).toBeNull();
    expect(issues(withArgs([{ name, value: 'x' }]))).toEqual([]);
  });

  it('a stored setup with a reserved name still parses (the check is at compile, not in the schema)', () => {
    expect(parseSetup(withArgs([{ name: 'TAG', value: 'x' }])).ok).toBe(true);
  });

  it('the prefixes are refused for any name that starts with them', () => {
    for (const p of RESERVED_NAME_PREFIXES) expect(reservedBuildArgReason(`${p}ANY`)).not.toBeNull();
  });
});

describe('the reserved list stays honest: every UPPER-CASE variable of every generated script is on it', () => {
  const envs = (): Array<[string, Env]> => {
    const u = uat();
    const p = prod();
    const local = {
      ...u,
      app: {
        ...u.app,
        build: {
          target: 't',
          args: [
            { name: 'MY_ARG', value: 'x' },
            { name: 'MY_KEY', secret: 'MY_SECRET' },
          ],
        },
        alsoRebuild: [{ service: 'worker', imageName: 'w' }],
      },
    };
    const sshBuild = {
      ...p,
      app: {
        ...p.app,
        build: {
          args: [
            { name: 'MY_ARG', value: 'x' },
            { name: 'MY_KEY', secret: 'MY_SECRET' },
          ],
        },
      },
    };
    const registry = {
      ...withSteps(p, [
        { kind: 'build_image_local' },
        { kind: 'push_image_registry' },
        { kind: 'pull_image_ssh' },
        { kind: 'set_image_var' },
        { kind: 'compose_up_remote' },
      ]),
      app: { ...p.app, registry: 'registry.example.com' },
    };
    const onServer = withSteps({ ...p, app: { ...p.app, imageVar: undefined } }, [
      { kind: 'ship_source_ssh' },
      { kind: 'build_image_server' },
      { kind: 'write_override' },
      { kind: 'compose_up_remote' },
    ]);
    const own = {
      ...withSteps(u, []),
      ownScript: { path: 'deploy/uat.sh', sha256: 'a'.repeat(64), args: [], services: [] },
    };
    const direct = directEnv({
      name: 'site',
      label: 'Site',
      target: 'site',
      hosting: 'this_computer',
      appDir: '/srv/site',
      manager: { kind: 'systemd', unit: 'site.service', scope: 'user', sudo: false },
      healthUrl: 'http://localhost:3000/',
    } as never) as unknown as Env;
    return [
      ['local legacy', withSteps(u, [copy(), ...u.steps])],
      ['local with build settings', local],
      ['ssh ship', withSteps(p, [copy(), ...p.steps])],
      ['ssh build here with build settings', sshBuild],
      ['ssh registry', registry],
      ['ssh build on server', onServer],
      ['own script', own],
      ['direct', direct],
    ];
  };

  it.each(envs())('%s', (_label, env) => {
    const setup = DeliverySetupSchema.parse(setupOf(env as never));
    const text = compileEnvScript(setup, setup.environments[0] as SetupEnv);
    const names = new Set<string>();
    for (const m of text.matchAll(/(?:^|[\s;(])(?:export\s+|local\s+)?([A-Z][A-Z0-9_]*)\+?=/gm))
      names.add(m[1] as string);
    for (const m of text.matchAll(/\$\{?([A-Z][A-Z0-9_]*)/g)) names.add(m[1] as string);
    const own = new Set(['MY_ARG', 'MY_KEY', 'MY_SECRET', 'POSTGRES_USER', 'POSTGRES_DB']);
    expect(names.size).toBeGreaterThan(10);
    expect(names.has('TAG') || names.has('RELEASE')).toBe(true);
    const missing = [...names].filter((n) => !own.has(n) && reservedBuildArgReason(n) === null);
    expect(missing).toEqual([]);
  });
});
