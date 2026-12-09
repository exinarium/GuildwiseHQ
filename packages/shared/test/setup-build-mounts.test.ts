import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCommandLines,
  buildMountIds,
  buildSecretNames,
  compileSetup,
  dockerfileMountLine,
  earlierScriptsOf,
  hasBuildMounts,
  parseRecipe,
  parseSetup,
  type SetupEnv,
  sshShipEnv,
} from '../src/index.ts';
import { FIRST_ADOPTER } from './setup-fixtures.ts';

/**
 * Secret mounts: a deploy secret given to the build as a BuildKit secret (`RUN --mount=type=secret,id=NAME`), never as a build
 * argument. The compiled scripts hold only names; compose reads the value from the environment.
 */

const MARKER = 'MARKER_7c1d';

type Env = Record<string, unknown> & { app: Record<string, unknown> };

function withBuild(uat: Record<string, unknown>) {
  const s = FIRST_ADOPTER() as unknown as { environments: Env[] };
  const u = s.environments[0] as Env;
  u.app = { ...u.app, ...uat };
  return s;
}

const MOUNT_BUILD = { mounts: [{ id: 'NPM_TOKEN', secret: 'UAT_NPM_TOKEN' }] };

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
const bashOk = (c: string) => spawnSync('bash', ['-n'], { input: c, encoding: 'utf8' }).status === 0;

const sshBase = {
  name: 'production',
  label: 'Live site',
  target: 'flow5-server',
  host: 'flow5-server',
  composeFile: '/srv/app/compose.yaml',
  composeProject: 'demo-flow5-remote',
  service: 'demo-server',
  imageName: 'demo-server',
  healthUrl: 'http://192.168.1.13:5500/ready',
};
function sshEnv(method: 'ship' | 'build_on_server', app: Record<string, unknown> = {}): SetupEnv {
  const e = sshShipEnv({ ...sshBase, method });
  return { ...e, app: { ...e.app, ...app } } as SetupEnv;
}
const sshScript = (e: unknown) =>
  (
    compile({ environments: [e] }).files.find((f) => f.path === 'scripts/production.sh') as {
      content: string;
    }
  ).content;

/** The text of the shell function `name` (from its first line to the closing brace). */
function fnText(c: string, name: string): string {
  const at = c.indexOf(`${name}() {`);
  expect(at, name).toBeGreaterThanOrEqual(0);
  return c.slice(at, c.indexOf('\n}\n', at) + 3);
}

describe('secret mounts: the model and the validation', () => {
  it('accepts a mount alone, with arguments and with a target', () => {
    expect(parseSetup(withBuild({ build: MOUNT_BUILD })).ok).toBe(true);
    expect(
      parseSetup(
        withBuild({ build: { target: 'runtime', args: [{ name: 'A', value: '1' }], ...MOUNT_BUILD } }),
      ).ok,
    ).toBe(true);
  });

  it.each([
    ['an id with a comma', 'a,b'],
    ['an id starting with a dash', '-x'],
    ['an empty id', ''],
    ['an id with a slash', 'a/b'],
    ['an id with a space', 'a b'],
    ['an id with an equals sign', 'a=b'],
  ])('refuses %s', (_label, id) => {
    expect(parseSetup(withBuild({ build: { mounts: [{ id, secret: 'UAT_NPM_TOKEN' }] } })).ok).toBe(false);
  });

  it('accepts ids with dots, dashes and lower case', () => {
    expect(parseSetup(withBuild({ build: { mounts: [{ id: 'npm.token-1', secret: 'S1' }] } })).ok).toBe(true);
  });

  it('refuses an empty mount list and a secret name in lower case', () => {
    expect(parseSetup(withBuild({ build: { mounts: [] } })).ok).toBe(false);
    expect(parseSetup(withBuild({ build: { mounts: [{ id: 'A', secret: 'key' }] } })).ok).toBe(false);
  });

  it('refuses a duplicate id, an id that is also a build argument, and one id with two secrets', () => {
    expect(
      issues(
        withBuild({
          build: {
            mounts: [
              { id: 'NPM_TOKEN', secret: 'S1' },
              { id: 'NPM_TOKEN', secret: 'S2' },
            ],
          },
        }),
      ).join(),
    ).toMatch(/The secret mount NPM_TOKEN of "app" is listed twice/);
    expect(
      issues(withBuild({ build: { args: [{ name: 'NPM_TOKEN', secret: 'S1' }], ...MOUNT_BUILD } })).join(),
    ).toMatch(/NPM_TOKEN of "app" is both a build argument and a secret mount/);
    expect(
      issues(
        withBuild({
          build: MOUNT_BUILD,
          alsoRebuild: [
            {
              service: 'worker',
              imageName: 'aom-uat-worker',
              build: { mounts: [{ id: 'NPM_TOKEN', secret: 'PROD_NPM' }] },
            },
          ],
        }),
      ).join(),
    ).toMatch(/The secret mount NPM_TOKEN reads UAT_NPM_TOKEN in "app" but PROD_NPM in "worker"/);
  });

  it('the same id with the same secret in two parts is one compose secret', () => {
    const s = withBuild({
      build: MOUNT_BUILD,
      alsoRebuild: [{ service: 'worker', imageName: 'aom-uat-worker', build: MOUNT_BUILD }],
    });
    expect(issues(s)).toEqual([]);
  });

  it('refuses a reserved id and a reserved secret, naming the mount', () => {
    const out = issues(
      withBuild({
        build: {
          mounts: [
            { id: 'DOCKER_HOST', secret: 'S1' },
            { id: 'OK', secret: 'AOM_BA_X' },
          ],
        },
      }),
    ).join('\n');
    expect(out).toMatch(/the secret mount DOCKER_HOST of "app" cannot be used: .*Rename it/);
    expect(out).toMatch(/the secret mount OK of "app" reads the secret AOM_BA_X, which cannot be used/);
  });

  it('buildSecretNames lists the arguments’ secrets first, then the mounts’ secrets, once', () => {
    const env = {
      app: {
        build: { args: [{ name: 'A', secret: 'S1' }], mounts: [{ id: 'M', secret: 'S3' }] },
        alsoRebuild: [
          {
            service: 'w',
            imageName: 'w',
            build: { args: [{ name: 'B', secret: 'S2' }], mounts: [{ id: 'N', secret: 'S1' }] },
          },
        ],
      },
    } as unknown as Parameters<typeof buildSecretNames>[0];
    expect(buildSecretNames(env)).toEqual(['S1', 'S2', 'S3']);
    expect(hasBuildMounts(env)).toBe(true);
    expect(buildMountIds(env)).toEqual([
      { id: 'M', secret: 'S3' },
      { id: 'N', secret: 'S1' },
    ]);
  });
});

describe('secret mounts: this computer', () => {
  const r = compile(withBuild({ build: MOUNT_BUILD }));
  const script = fileOf(r, 'scripts/uat.sh');

  it('is valid bash with the build secrets writer: build.secrets and an environment source, names only', () => {
    expect(bashOk(script)).toBe(true);
    const w = fnText(script, 'write_build_secrets');
    expect(w).toContain('export AOM_BA_M1="${UAT_NPM_TOKEN:-}"');
    expect(w).toContain(`printf '  %s:\\n    build:\\n      secrets:\\n' "$SERVICE"`);
    expect(w).toContain(`printf '        - "%s"\\n' 'NPM_TOKEN'`);
    expect(w).toContain(`printf '  "%s":\\n    environment: "%s"\\n' 'NPM_TOKEN' 'AOM_BA_M1'`);
  });

  it('never makes the mount a build argument', () => {
    expect(script).not.toContain('--build-arg');
    expect(fnText(script, 'write_build_override')).not.toContain('NPM_TOKEN');
    expect(fnText(script, 'write_build_override')).not.toContain('args:');
  });

  it('the secrets file goes only to the build, with BuildKit, after the checks; up does not get it', () => {
    expect(script).toContain('  SECRETS="$WORK/build-secrets.yml"');
    expect(script).toContain('  write_build_secrets "$SECRETS"');
    expect(script).toContain('  docker buildx version >/dev/null 2>&1 || die ');
    expect(script).toContain('  dc -f "$OVERRIDE" -f "$SECRETS" config -q >/dev/null 2>&1 || die ');
    expect(script).toContain(
      '  DOCKER_BUILDKIT=1 dc -f "$OVERRIDE" -f "$SECRETS" build "$SERVICE" </dev/null',
    );
    expect(script).toContain('  dc -f "$OVERRIDE" up -d --no-build --no-deps "$SERVICE"');
    expect(script).not.toMatch(/SECRETS" up/);
    expect(script).toContain(
      'the secret mount NPM_TOKEN needs the secret UAT_NPM_TOKEN, which is not set on this computer',
    );
  });

  it('the secrets writer, run with bash, writes names only and exports the value', () => {
    const w = fnText(script, 'write_build_secrets');
    const dir = mkdtempSync(join(tmpdir(), 'aom-bm-'));
    const run = spawnSync(
      'bash',
      ['-c', `set -eu\nSERVICE=app\n${w}\nwrite_build_secrets "$D/s.yml"\nprintf %s "$AOM_BA_M1" > "$D/v"`],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', D: dir, UAT_NPM_TOKEN: MARKER } },
    );
    expect(run.status, run.stderr).toBe(0);
    const file = readFileSync(join(dir, 's.yml'), 'utf8');
    expect(file).toBe(
      'services:\n  app:\n    build:\n      secrets:\n        - "NPM_TOKEN"\nsecrets:\n  "NPM_TOKEN":\n    environment: "AOM_BA_M1"\n',
    );
    expect(readFileSync(join(dir, 'v'), 'utf8')).toBe(MARKER);
    rmSync(dir, { recursive: true, force: true });
  });

  it('the recipe names the mount secret, so the deploying computer resolves it and hides it in the log', () => {
    const recipe = parseRecipe(fileOf(r, 'recipe.yaml'));
    expect(recipe.ok).toBe(true);
    if (recipe.ok) expect(recipe.recipe.environments[0]?.secrets).toContain('UAT_NPM_TOKEN');
  });

  it('the build command line names the mount and its Dockerfile line; text keeps the old shape without mounts', () => {
    const e = r.setup.environments[0] as SetupEnv;
    const [line] = buildCommandLines(e);
    expect(line?.command).toContain('-f <override> -f <build secrets> build app');
    expect(line?.mounts).toEqual([
      { id: 'NPM_TOKEN', secret: 'UAT_NPM_TOKEN', dockerfileLine: dockerfileMountLine('NPM_TOKEN') },
    ]);
    expect(line?.text).toContain('secret mounts NPM_TOKEN (from secret UAT_NPM_TOKEN)');
    expect(dockerfileMountLine('NPM_TOKEN')).toMatch(/^RUN --mount=type=secret,id=NPM_TOKEN /);
    const plain = compile(withBuild({ build: { target: 'runtime' } })).setup.environments[0] as SetupEnv;
    const [p] = buildCommandLines(plain);
    expect('mounts' in (p as object)).toBe(false);
    expect(p?.command).not.toContain('<build secrets>');
    expect(p?.text).not.toContain('secret mounts');
  });

  it('a compose_run step of a built part also builds with the secrets file', () => {
    const s = withBuild({ build: MOUNT_BUILD }) as unknown as { environments: Env[] };
    const u = s.environments[0] as Env & { steps: Array<Record<string, unknown>> };
    const at = u.steps.findIndex((x) => x.kind === 'compose_up_local');
    u.steps.splice(at, 0, { kind: 'compose_run', label: 'migrate', argv: ['npm', 'run', 'migrate'] });
    const c = fileOf(compile(s), 'scripts/uat.sh');
    expect(bashOk(c)).toBe(true);
    expect(c).toContain(
      '  DOCKER_BUILDKIT=1 dc -f "$OVERRIDE" -f "$SECRETS" build "$RUN_SERVICE" </dev/null',
    );
    expect(c).toMatch(/dc -f "\$OVERRIDE" run --rm -T "\$RUN_SERVICE"/);
  });

  it('without mounts nothing of this is in the script', () => {
    const c = fileOf(
      compile(withBuild({ build: { args: [{ name: 'A', secret: 'S1' }] } })),
      'scripts/uat.sh',
    );
    expect(c).not.toContain('write_build_secrets');
    expect(c).not.toContain('DOCKER_BUILDKIT');
    expect(c).not.toContain('buildx');
    expect(c).not.toContain('AOM_BA_M');
  });
});

describe('secret mounts: a server, built here', () => {
  it('one service: the secrets file goes with the build in the private folder, BuildKit is checked', () => {
    const c = sshScript(sshEnv('ship', { build: MOUNT_BUILD }));
    expect(bashOk(c)).toBe(true);
    expect(fnText(c, 'write_build_secrets')).toContain(`'NPM_TOKEN' 'AOM_BA_M1'`);
    expect(c).toContain('    write_build_secrets "$BUILD_DIR/secrets.yml"');
    expect(c).toContain('  docker buildx version >/dev/null 2>&1 || die ');
    expect(c).toContain(
      '    docker compose -p guildwise-build -f "$BUILD_DIR/override.yml" -f "$BUILD_DIR/secrets.yml" config -q >/dev/null 2>&1 || die ',
    );
    expect(c).toContain(
      '    DOCKER_BUILDKIT=1 docker compose -p guildwise-build -f "$BUILD_DIR/override.yml" -f "$BUILD_DIR/secrets.yml" build "$SERVICE" </dev/null',
    );
    expect(c).not.toContain('--build-arg');
    expect(
      earlierScriptsOf(
        compile({ environments: [sshEnv('ship', { build: MOUNT_BUILD })] }).setup,
        sshEnv('ship', { build: MOUNT_BUILD }),
      ),
    ).toEqual([]);
  });

  it('several services: one secrets file lists each part that has mounts', () => {
    const c = sshScript(
      sshEnv('ship', {
        build: MOUNT_BUILD,
        alsoRebuild: [
          {
            service: 'worker',
            imageName: 'demo-worker',
            build: { mounts: [{ id: 'PIP_TOKEN', secret: 'S2' }] },
          },
        ],
      }),
    );
    expect(bashOk(c)).toBe(true);
    const w = fnText(c, 'write_build_secrets');
    expect(w).toContain('"$SERVICE"');
    expect(w).toContain('"$SERVICE_2"');
    expect(w).toContain(`'NPM_TOKEN' 'AOM_BA_M1'`);
    expect(w).toContain(`'PIP_TOKEN' 'AOM_BA_M2'`);
    expect(c).toContain('build "$SERVICE_2" </dev/null');
    expect(c.match(/DOCKER_BUILDKIT=1 docker compose/g)?.length).toBe(2);
  });
});

describe('secret mounts: a server, built on the server', () => {
  const BUILD = { args: [{ name: 'A', secret: 'S1' }], ...MOUNT_BUILD };

  it('the feed carries the mount value after the argument values; build.yml declares the secret', () => {
    const c = sshScript(sshEnv('build_on_server', { build: BUILD }));
    expect(bashOk(c)).toBe(true);
    expect(fnText(c, 'send_build_args_1')).toContain(
      `builtin printf '%s\\0' "\${S1:-}" "\${UAT_NPM_TOKEN:-}"`,
    );
    expect(c).toContain('for v in AOM_BA_1_1 AOM_BA_M1; do');
    expect(c).toContain(`  printf '      secrets:\\n'`);
    expect(c).toContain(`  printf '  "%s":\\n    environment: "%s"\\n' 'NPM_TOKEN' 'AOM_BA_M1'`);
    expect(c).toContain('exit 62; }');
    expect(c).toContain('exit 63; }');
    expect(c).toContain('DOCKER_BUILDKIT=1 dc "${pa[@]}" -f "$tmpd/build.yml" build "$svc" </dev/null');
    expect(c).toContain('the secret mount NPM_TOKEN needs the secret UAT_NPM_TOKEN');
  });

  it('a mount alone is fed too, with no args block', () => {
    const c = sshScript(sshEnv('build_on_server', { build: MOUNT_BUILD }));
    expect(bashOk(c)).toBe(true);
    expect(c).toContain('for v in AOM_BA_M1; do');
    expect(c).toContain('remote_fed send_build_args_1');
    expect(c).not.toContain(`printf '      args:\\n'`);
  });

  /** The feed and the remote build run with bash, an ssh that runs here and a docker that reports what it got. */
  function harnessRun(c: string, envVars: Record<string, string>) {
    const lineOf = (start: string) => c.split('\n').find((l) => l.startsWith(start)) as string;
    const helpers = [lineOf('rquote() {'), lineOf("REMOTE_PRE='")].join('\n');
    const feeds = c.slice(
      c.indexOf('send_build_args_1() {'),
      c.indexOf('\n}\n', c.indexOf('remote_fed() {')) + 3,
    );
    const step = c.slice(c.indexOf('# step 2'));
    const call = step.slice(
      step.indexOf('\nelse\n') + 6,
      step.indexOf('\nAOM_REMOTE\n', step.indexOf('\nelse\n')) + 12,
    );
    const log = mkdtempSync(join(tmpdir(), 'aom-bm-'));
    const harness = [
      'set -euo pipefail',
      'die() { printf "AOM: %s\\n" "$*" >&2; exit 1; }',
      'rsh() { printf "%s\\0" "$@" >> "$LOG/argv"; bash -c "$1"; }',
      'mkdir -p "$LOG/bin"',
      `printf '%s\\n' '#!/bin/bash' 'echo "$*" >> "$LOG/docker"' '[ "$1" = image ] && exit 1' '[ "$1 $2" = "compose version" ] && exit 0' '[ "$1" = buildx ] && exit \${NO_BUILDX:-0}' 'for a in "$@"; do case "$a" in */build.yml) cp "$a" "$LOG/override";; esac; done' 'env | grep -E "^(AOM_BA_|DOCKER_BUILDKIT)" | sort > "$LOG/env" || true' '[ -z "\${FAIL_BUILD:-}" ] || exit 1' > "$LOG/bin/docker"`,
      'chmod +x "$LOG/bin/docker"',
      'export PATH="$LOG/bin:$PATH" TMPDIR="$LOG"',
      'APP_DIR="$LOG"; COMPOSE_FILE="$LOG/compose.yaml"; SERVICE=demo-server; TAG=demo-server:abc; SRC_DEST="$LOG/src"; COMPOSE_PROJECT=demo',
      helpers,
      feeds,
      call,
    ].join('\n');
    const r = spawnSync('bash', ['-c', harness], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LOG: log, ...envVars },
    });
    const read = (f: string) => (existsSync(join(log, f)) ? readFileSync(join(log, f), 'utf8') : '');
    const leftOver = readdirSync(log).filter((n) => n.startsWith('aom-build.'));
    return {
      code: r.status,
      output: `${r.stdout}${r.stderr}`,
      read,
      leftOver,
      done: () => rmSync(log, { recursive: true, force: true }),
    };
  }

  const one = () => sshScript(sshEnv('build_on_server', { build: BUILD }));

  it('the value reaches only the build environment; build.yml holds names; the private folder is gone', () => {
    const r = harnessRun(one(), { S1: 'arg-value', UAT_NPM_TOKEN: MARKER });
    expect(r.code, r.output).toBe(0);
    expect(r.read('env')).toBe(`AOM_BA_1_1=arg-value\nAOM_BA_M1=${MARKER}\nDOCKER_BUILDKIT=1\n`);
    expect(r.read('argv')).not.toContain(MARKER);
    const b64 = /printf %s (\S+) \|/.exec(r.read('argv'))?.[1] ?? '';
    expect(Buffer.from(b64, 'base64').toString()).not.toContain(MARKER);
    expect(r.read('docker')).toContain('buildx version');
    expect(r.read('docker')).toContain('config -q');
    expect(r.read('docker')).not.toContain(MARKER);
    expect(r.read('override')).toContain('"NPM_TOKEN":\n    environment: "AOM_BA_M1"');
    expect(r.read('override')).toContain('      secrets:\n        - "NPM_TOKEN"');
    expect(r.read('override')).not.toContain(MARKER);
    expect(r.output).not.toContain(MARKER);
    expect(r.leftOver).toEqual([]);
    r.done();
  });

  it('a failed build, or no BuildKit on the server, fails clearly; the private folder is gone', () => {
    const f = harnessRun(one(), { S1: 'a', UAT_NPM_TOKEN: MARKER, FAIL_BUILD: '1' });
    expect(f.code).toBe(1);
    expect(f.output).not.toContain(MARKER);
    expect(f.leftOver).toEqual([]);
    f.done();
    const b = harnessRun(one(), { S1: 'a', UAT_NPM_TOKEN: MARKER, NO_BUILDX: '1' });
    expect(b.code).toBe(1);
    expect(b.output).toContain(
      'the secret mounts need BuildKit (docker buildx) on the server; nothing was built',
    );
    expect(b.read('docker')).not.toMatch(/ build demo-server/);
    expect(b.leftOver).toEqual([]);
    b.done();
  });
});

describe('secret mounts: setups without them are unchanged', () => {
  it('compiles the same with and without an absent mounts key', () => {
    const a = compile(withBuild({ build: { args: [{ name: 'A', secret: 'S1' }] } }));
    const b = compile(withBuild({ build: { args: [{ name: 'A', secret: 'S1' }], mounts: undefined } }));
    expect(b.hash).toBe(a.hash);
    expect(a.files.map((f) => f.content).join('\n')).not.toContain('AOM_BA_M');
  });
});
