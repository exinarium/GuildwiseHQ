import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildCommandLines,
  buildSecretNames,
  compileSetup,
  DeliverySetupSchema,
  parseRecipe,
  parseSetup,
} from '../src/index.ts';
import { FIRST_ADOPTER } from './setup-fixtures.ts';

type Env = Record<string, unknown> & { app: Record<string, unknown> };

/** The first adopter with build settings added to its environments. */
function withBuild(uat: Record<string, unknown>, production?: Record<string, unknown>) {
  const s = FIRST_ADOPTER() as unknown as { environments: Env[] };
  const [u, p] = s.environments as [Env, Env];
  u.app = { ...u.app, ...uat };
  if (production) p.app = { ...p.app, ...production };
  return s;
}

const CLOUD = {
  build: {
    target: 'runtime',
    args: [
      { name: 'RUNNER_RELEASE', value: 'own-key' },
      { name: 'AOM_RUNNER_RELEASE_PUBKEY', secret: 'UAT_RUNNER_PUBKEY' },
    ],
  },
  alsoRebuild: [
    { service: 'video-worker', imageName: 'aom-uat-video-worker', build: { target: 'video-worker' } },
  ],
};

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

describe('build settings: the model', () => {
  it('accepts text and secret arguments, a target and other parts to rebuild', () => {
    expect(parseSetup(withBuild(CLOUD)).ok).toBe(true);
  });

  it('a setup without build settings has neither key after parsing (no default changes setup.json)', () => {
    const r = DeliverySetupSchema.parse(FIRST_ADOPTER());
    for (const e of r.environments) {
      expect('build' in e.app).toBe(false);
      expect('alsoRebuild' in e.app).toBe(false);
    }
  });

  it.each([
    ['a name starting with a digit', { build: { args: [{ name: '1X', value: 'a' }] } }],
    ['a name with a dash', { build: { args: [{ name: 'A-B', value: 'a' }] } }],
    ['a value with a newline', { build: { args: [{ name: 'A', value: 'a\nb' }] } }],
    ['a secret name in lower case', { build: { args: [{ name: 'A', secret: 'key' }] } }],
    ['both a value and a secret', { build: { args: [{ name: 'A', value: 'a', secret: 'KEY' }] } }],
    ['an empty argument list', { build: { args: [] } }],
    ['an empty list of other parts', { alsoRebuild: [] }],
    ['a target with a space', { build: { target: 'run time' } }],
  ])('refuses %s', (_label, app) => {
    expect(parseSetup(withBuild(app)).ok).toBe(false);
  });

  it('refuses a duplicate argument, the app as another part, the database part and a shared image name', () => {
    expect(
      issues(
        withBuild({
          build: {
            args: [
              { name: 'A', value: '1' },
              { name: 'A', value: '2' },
            ],
          },
        }),
      ).join(),
    ).toMatch(/A of "app" is listed twice/);
    expect(issues(withBuild({ alsoRebuild: [{ service: 'app', imageName: 'x' }] })).join()).toMatch(
      /the app itself/,
    );
    expect(issues(withBuild({ alsoRebuild: [{ service: 'postgres', imageName: 'x' }] })).join()).toMatch(
      /runs the database/,
    );
    expect(issues(withBuild({ alsoRebuild: [{ service: 'w', imageName: 'aom-uat-app' }] })).join()).toMatch(
      /its own image name/,
    );
  });

  it('a server: other parts are refused with a settings line; build settings need the build on this computer', () => {
    expect(issues(withBuild({}, { alsoRebuild: [{ service: 'w', imageName: 'w' }] })).join()).toMatch(
      /settings line GUILDWISE_IMAGE is not used/,
    );
    expect(parseSetup(withBuild({}, { build: CLOUD.build })).ok).toBe(true);
  });

  it('buildSecretNames lists the secrets of every part once, in order', () => {
    const env = {
      app: {
        build: {
          args: [
            { name: 'A', secret: 'S1' },
            { name: 'B', value: 'x' },
          ],
        },
        alsoRebuild: [
          {
            service: 'w',
            imageName: 'w',
            build: {
              args: [
                { name: 'C', secret: 'S2' },
                { name: 'D', secret: 'S1' },
              ],
            },
          },
        ],
      },
    } as unknown as Parameters<typeof buildSecretNames>[0];
    expect(buildSecretNames(env)).toEqual(['S1', 'S2']);
  });
});

describe('build settings: the compiled files', () => {
  const r = compile(withBuild(CLOUD));
  const script = fileOf(r, 'scripts/uat.sh');

  it('the recipe names the secret, so the deploying computer resolves it and hides it in the log', () => {
    const recipe = parseRecipe(fileOf(r, 'recipe.yaml'));
    expect(recipe.ok).toBe(true);
    if (recipe.ok)
      expect(recipe.recipe.environments.find((e) => e.name === 'uat')?.secrets).toEqual([
        'UAT_RUNNER_PUBKEY',
      ]);
  });

  it('the script passes bash -n', () => {
    const res = spawnSync('bash', ['-n'], { input: script });
    expect(res.status, res.stderr.toString()).toBe(0);
  });

  it('builds every part with its target and arguments, then switches them together', () => {
    expect(script).toContain("SERVICE_2='video-worker'");
    expect(script).toContain('TAG_2="$IMAGE_2:$SHORT"');
    expect(script).toContain("export AOM_BA_1_1='own-key'");
    expect(script).toContain('export AOM_BA_1_2="${UAT_RUNNER_PUBKEY:-}"');
    expect(script).toContain(`printf '        %s: "\${%s}"\\n' 'AOM_RUNNER_RELEASE_PUBKEY' 'AOM_BA_1_2'`);
    expect(script).toContain(`printf '      target: "%s"\\n' 'video-worker'`);
    const b1 = script.indexOf('dc -f "$OVERRIDE" build "$SERVICE"');
    const b2 = script.indexOf('dc -f "$OVERRIDE" build "$SERVICE_2"');
    const sw = script.indexOf('  SWITCHED=1', b2);
    const up = script.indexOf('dc -f "$OVERRIDE" up -d --no-build --no-deps "$SERVICE" "$SERVICE_2"');
    expect(b1).toBeGreaterThan(0);
    expect(b1 < b2 && b2 < sw && sw < up).toBe(true);
    expect(script).toContain('step 2, service video-worker: the build failed (target video-worker)');
    expect(script).toContain(
      'step 2, service app: the build argument AOM_RUNNER_RELEASE_PUBKEY needs the secret UAT_RUNNER_PUBKEY',
    );
  });

  it('the dry run prints the masked build commands', () => {
    expect(script).toContain(
      "would 'build app: docker compose -p aom-uat -f ~/.config/aom-uat/docker-compose.yml -f <override> build app (target runtime; build arguments RUNNER_RELEASE=own-key AOM_RUNNER_RELEASE_PUBKEY=****)'",
    );
  });

  it('rolls back every switched part and prunes the images of each', () => {
    expect(script).toContain(`BACK+=("$SERVICE_2")`);
    expect(script).toContain('docker image ls --format \'{{.Repository}}:{{.Tag}}\' "$IMAGE_2"');
    expect(script).toContain('[ "$PREVIOUS_2" = "$TAG_2" ]');
  });

  it('a literal with quotes, spaces and $ is single-quoted once, and nothing else carries the value', () => {
    const s = fileOf(
      compile(withBuild({ build: { args: [{ name: 'MSG', value: `it's a "$HOME" value` }] } })),
      'scripts/uat.sh',
    );
    expect(s).toContain(`export AOM_BA_1_1='it'\\''s a "$HOME" value'`);
    expect(s.split(`"$HOME" value`).length).toBe(3); // the export, and the dry-run line
    const res = spawnSync('bash', ['-n'], { input: s });
    expect(res.status).toBe(0);
  });

  it('a server that builds here passes the arguments only through private names and the build override', () => {
    const s = fileOf(compile(withBuild({}, { build: CLOUD.build })), 'scripts/production.sh');
    expect(s).toContain(
      'docker compose -p guildwise-build -f "$BUILD_DIR/override.yml" build "$SERVICE" </dev/null',
    );
    expect(s).toContain(`export AOM_BA_1_1='own-key'`);
    expect(s).toContain('export AOM_BA_1_2="${UAT_RUNNER_PUBKEY:-}"');
    expect(s).not.toContain('export RUNNER_RELEASE=');
    expect(s).not.toContain('export AOM_RUNNER_RELEASE_PUBKEY=');
    expect(s).not.toContain('--build-arg');
    expect(s).toContain(`printf '        %s: "\${%s}"\\n' 'RUNNER_RELEASE' 'AOM_BA_1_1'`);
    // the temporary folder's trap stays inside the subshell: the script's own EXIT trap is not replaced
    expect(s).toContain(`    trap 'rm -rf -- "$BUILD_DIR"' EXIT`);
    expect(s).toContain('docker compose (version 2) is needed on this computer to build with build settings');
    expect(spawnSync('bash', ['-n'], { input: s }).status).toBe(0);
  });

  it('a server that builds here without build settings keeps its plain docker build', () => {
    const s = fileOf(compile(FIRST_ADOPTER()), 'scripts/production.sh');
    expect(s).toContain('  docker build -t "$TAG" "$CHECKOUT"');
    expect(s).not.toContain('write_build_override');
  });
});

describe('buildCommandLines', () => {
  it('shows text values in full and secret values as ****', () => {
    const r = compile(withBuild(CLOUD));
    const uat = r.setup.environments.find((e) => e.name === 'uat');
    const lines = buildCommandLines(uat as NonNullable<typeof uat>);
    expect(lines.map((l) => l.service)).toEqual(['app', 'video-worker']);
    expect(lines[0]?.args).toEqual([
      { name: 'RUNNER_RELEASE', shown: 'own-key', secret: null },
      { name: 'AOM_RUNNER_RELEASE_PUBKEY', shown: '****', secret: 'UAT_RUNNER_PUBKEY' },
    ]);
    expect(lines[1]?.text).toBe(
      'build video-worker: docker compose -p aom-uat -f ~/.config/aom-uat/docker-compose.yml -f <override> build video-worker (target video-worker; no build arguments)',
    );
  });

  it('a setup without build settings shows the build it runs today', () => {
    const r = compile(FIRST_ADOPTER());
    const [uat, prod] = r.setup.environments;
    expect(buildCommandLines(uat as NonNullable<typeof uat>).map((l) => l.text)).toEqual([
      'build app: docker compose -p aom-uat -f ~/.config/aom-uat/docker-compose.yml -f <override> build app (no target; no build arguments)',
    ]);
    expect(buildCommandLines(prod as NonNullable<typeof prod>)[0]?.command).toBe(
      'docker build -t guildwise-hq:<version> <the approved version>',
    );
  });
});
