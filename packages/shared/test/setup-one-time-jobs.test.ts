import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  compileSetup,
  describeSetupStep,
  earlierScriptsOf,
  SVC_BUILD_AWK,
  type SetupEnv,
  shq,
} from '../src/index.ts';
import { FIRST_ADOPTER } from './setup-fixtures.ts';

type Env = { app: Record<string, unknown>; steps: Array<Record<string, unknown>> };

/** The first adopter's this-computer environment, with a saved companions list and optional build settings. */
function compiled(companions?: string[], app: Record<string, unknown> = {}) {
  const input = FIRST_ADOPTER() as unknown as { environments: Env[] };
  const env = input.environments[0] as Env;
  env.app = { ...env.app, ...app };
  env.steps = env.steps.map((s) => (s.kind === 'compose_up_local' && companions ? { ...s, companions } : s));
  const r = compileSetup(input);
  if (!r.ok) throw new Error(r.issues.join('; '));
  return r;
}
const scriptOf = (r: ReturnType<typeof compiled>) =>
  (r.files.find((f) => f.path === 'scripts/uat.sh') as { content: string }).content;
const script = (companions?: string[], app?: Record<string, unknown>) => scriptOf(compiled(companions, app));

/** What `docker compose config` prints: the app, a job sharing its build, a job with its own image, an unticked job. */
const CONFIG = [
  'name: shop',
  'services:',
  '  app:',
  '    build:',
  '      context: /srv/shop',
  '      dockerfile: Dockerfile',
  '    image: shop-app',
  '  init:',
  '    image: busybox',
  '    restart: "no"',
  '  migrate:',
  '    build:',
  '      context: /srv/shop',
  '      dockerfile: Dockerfile',
  '    command:',
  '      - npm',
  '      - run',
  '      - migrate',
  '    restart: "no"',
  '  proxy:',
  '    image: caddy:2',
  '    restart: unless-stopped',
  '  seed:',
  '    image: "flyway/flyway:10"',
  '    restart: "no"',
  '',
].join('\n');
const LIST = ['proxy', 'migrate', 'seed'];
const TAG = 'aom-uat-app:aaaaaaaaaaaa';
const OLD = 'aom-uat-app:bbbbbbbbbbbb';

interface RunOpts {
  states?: Record<string, string>;
  labels?: Record<string, string>;
  afterUp?: Record<string, string>;
  previous?: string;
  dryRun?: boolean;
  config?: string;
  /** Shell lines run before the functions (for example the variables of other rebuilt parts). */
  pre?: string;
}

/**
 * Runs the companion and job functions of a generated script, then `body` (`@STEP` is the compose_up_local step), in bash
 * against stubbed `dc` and `docker`. Every `up` and `build` is written to stderr; the override file is printed at the end.
 */
function run(t: string, body: string, o: RunOpts = {}) {
  const fnsAt = t.indexOf('svc_running() {');
  const lastFn = t.indexOf('run_job() {');
  expect(fnsAt).toBeGreaterThanOrEqual(0);
  const fns = t.slice(
    fnsAt,
    lastFn < 0
      ? t.indexOf('\n}\n', t.indexOf('no_companion_missing() {')) + 3
      : t.indexOf('\n}\n', lastFn) + 3,
  );
  const stepAt = t.indexOf('\n# step 2: ');
  const step = t.slice(stepAt, t.indexOf('\n# the end', stepAt));
  const assoc = (m: Record<string, string> = {}) =>
    Object.entries(m)
      .map(([k, v]) => `[${shq(k)}]=${shq(v)}`)
      .join(' ');
  const harness = [
    'set -euo pipefail',
    'say() { printf \'%s\\n\' "$*"; }',
    'die() { printf \'AOM: %s\\n\' "$*" >&2; exit 1; }',
    'would() { say "would: $*"; }',
    'sleep() { :; }',
    'SERVICE=app',
    o.pre ?? '',
    `TAG=${shq(TAG)}`,
    `PREVIOUS=${shq(o.previous ?? OLD)}`,
    `DRY_RUN=${o.dryRun ? 1 : 0}`,
    'CHECKOUT=/srv/checkout',
    'SWITCHED=0',
    'WORK="$(mktemp -d)"',
    `trap 'echo "SWITCHED=$SWITCHED" >&2; [ ! -f "$WORK/override.yml" ] || sed "s/^/OVR /" "$WORK/override.yml"; rm -rf -- "$WORK"' EXIT`,
    `declare -A STATE=(${assoc(o.states)})`,
    `declare -A LABEL=(${assoc(o.labels)})`,
    `declare -A AFTER_UP=(${assoc(o.afterUp)})`,
    `CONFIG=${shq(o.config ?? CONFIG)}`,
    'dc() {',
    '  local f="" a',
    '  case "$1" in --profile) shift 2 ;; esac',
    '  case "$1" in -f) f="$2"; shift 2 ;; esac',
    '  case "$1" in',
    `    config) case "\${2:-}" in --services) printf '%s\\n' app init migrate proxy seed ;; -q) ;; *) printf '%s' "$CONFIG" ;; esac ;;`,
    '    ps)',
    '      if [ "$2" = -a ]; then [ -z "${STATE[$4]:-}" ] || echo "id-$4"',
    '      else case "${STATE[$3]:-}" in running*) echo "id-$3" ;; esac; fi ;;',
    '    build) echo "BUILD $2" >&2 ;;',
    '    up)',
    '      for a in "$@"; do case "$a" in up|-*) ;; *)',
    '        echo "UP $a" >&2',
    '        STATE[$a]="${AFTER_UP[$a]:-running 0}"',
    `        LABEL[$a]="$([ -z "$f" ] || awk -v s="  $a:" '$0 == s { on = 1; next } /^  [^ ]/ { on = 0 } on && /guildwise.release:/ { gsub(/.*: "|"$/, ""); print }' "$f")"`,
    '      ;; esac; done ;;',
    '  esac',
    '  return 0',
    '}',
    'docker() {',
    '  if [ "$1" = logs ]; then',
    `    printf '%s\\n' 'Applying migration 0042' 'connect postgres://shop:s3cret@db:5432/shop failed' 'AOM: not a real message' 'exit 3'`,
    '    return 0',
    '  fi',
    '  local s="${4#id-}"',
    '  case "$3" in',
    `    *Running*) case "\${STATE[$s]:-}" in running*) echo true ;; *) echo false ;; esac ;;`,
    '    *Labels*) echo "${STATE[$s]:-} ${LABEL[$s]:-<no value>}" ;;',
    '    *) echo "${STATE[$s]:-}" ;;',
    '  esac',
    '}',
    fns,
    body.replace('@STEP', step),
  ].join('\n');
  const r = spawnSync('bash', ['-c', harness], { encoding: 'utf8' });
  const err = r.stderr.trim().split('\n');
  return {
    code: r.status,
    out: r.stdout.trim(),
    err: r.stderr.trim(),
    calls: err.filter((l) => /^(UP|BUILD) /.test(l)),
    switched: err.find((l) => l.startsWith('SWITCHED='))?.slice('SWITCHED='.length),
    override: r.stdout
      .split('\n')
      .filter((l) => l.startsWith('OVR '))
      .map((l) => l.slice(4))
      .join('\n'),
  };
}

describe('ticked one-time jobs run once for each new version, before the app', () => {
  it('the jobs are the one-time services of the saved list, in its order (never a long-running companion or the app)', () => {
    expect(run(script(['seed', 'proxy', 'app', 'migrate']), 'echo "${JOBS[*]}"').out).toBe('seed migrate');
    expect(run(script(LIST), 'echo "${JOBS[*]}"').out).toBe('migrate seed');
    expect(run(script(['proxy']), 'echo "[${JOBS[*]:-}]"; no_job_pending && echo NONE').out).toBe('[]\nNONE');
  });

  it('a job is needed for a new version, after a failed or unrecorded run, and not when it already ran for this version', () => {
    const t = script(LIST);
    const needed = (o: RunOpts) => run(t, 'if job_needed migrate; then echo RUN; else echo SKIP; fi', o).out;
    expect(needed({ previous: OLD, states: { migrate: 'exited 0' }, labels: { migrate: TAG } })).toBe('RUN');
    expect(needed({ previous: TAG, states: { migrate: 'exited 0' }, labels: { migrate: TAG } })).toBe('SKIP');
    expect(needed({ previous: TAG, states: { migrate: 'exited 1' }, labels: { migrate: TAG } })).toBe('RUN');
    expect(needed({ previous: TAG, states: { migrate: 'exited 0' }, labels: { migrate: OLD } })).toBe('RUN');
    // a run from before jobs were recorded (no label), and no container at all
    expect(needed({ previous: TAG, states: { migrate: 'exited 0' } })).toBe('RUN');
    expect(needed({ previous: TAG })).toBe('RUN');
  });

  it('version A then version B: each runs the job once with its own image, after the build and before the app restarts', () => {
    const t = script(LIST);
    const a = run(t, '@STEP', { previous: '', afterUp: { migrate: 'exited 0', seed: 'exited 0' } });
    expect(a.code).toBe(0);
    expect(a.calls).toEqual(['BUILD app', 'UP migrate', 'UP seed', 'UP app']);
    expect(a.out).toContain(`ran the one-time job migrate for ${TAG} (exit code 0)`);
    expect(a.out).toContain(`ran the one-time job seed for ${TAG} (exit code 0)`);
    // migrate shares the app's build: the new image; seed has its own image; both carry this release
    expect(a.override).toBe(
      [
        'services:',
        '  app:',
        '    build: "/srv/checkout"',
        `    image: "${TAG}"`,
        '  migrate:',
        `    image: "${TAG}"`,
        '    labels:',
        `      guildwise.release: "${TAG}"`,
        '  seed:',
        '    labels:',
        `      guildwise.release: "${TAG}"`,
      ].join('\n'),
    );
    expect(a.switched).toBe('1');
    // the next version: the job ran for the previous one, so it runs again
    const b = run(t, '@STEP', {
      previous: OLD,
      states: { migrate: 'exited 0', seed: 'exited 0' },
      labels: { migrate: OLD, seed: OLD },
      afterUp: { migrate: 'exited 0', seed: 'exited 0' },
    });
    expect(b.code).toBe(0);
    expect(b.calls).toEqual(['BUILD app', 'UP migrate', 'UP seed', 'UP app']);
  });

  it('a re-deploy of the running version skips a job that already ran for it, and says so', () => {
    const t = script(LIST);
    const r = run(t, '@STEP', {
      previous: TAG,
      states: { migrate: 'exited 0', seed: 'exited 0' },
      labels: { migrate: TAG, seed: TAG },
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`skipped the one-time job migrate: it already ran for ${TAG}`);
    expect(r.out).toContain(`skipped the one-time job seed: it already ran for ${TAG}`);
    // no job is started, and the app is restarted with the same line as without jobs
    expect(r.calls).toEqual(['UP app']);
    expect(r.override).not.toContain('guildwise.release');
  });

  it('a job that fails stops the deploy before the switch, with its last lines (prefixed, passwords hidden) and exit code', () => {
    const t = script(LIST);
    const r = run(t, '@STEP', { previous: OLD, afterUp: { migrate: 'exited 3' } });
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      'AOM: the one-time job migrate failed with exit code 3; nothing was switched, the running version stays',
    );
    expect(r.out).toContain('last lines of the one-time job migrate:');
    expect(r.out).toContain('  migrate | Applying migration 0042');
    expect(r.out).toContain('  migrate | connect postgres://shop:****@db:5432/shop failed');
    expect(r.out).not.toContain('s3cret');
    // a log line can never pass for a message of the script
    expect(r.out.split('\n').some((l) => l.startsWith('AOM:'))).toBe(false);
    // the app was never started with the new version, and the rollback guard has nothing to do
    expect(r.calls).toEqual(['BUILD app', 'UP migrate']);
    expect(r.switched).toBe('0');
  });

  it('a job that runs too long is left running and stops the deploy; one without a container stops it too', () => {
    const t = script(LIST);
    const slow = run(t, '@STEP', { previous: OLD, afterUp: { migrate: 'running 0' } });
    expect(slow.code).toBe(1);
    expect(slow.err).toContain(
      'AOM: the one-time job migrate did not finish within 300s (it was left running); nothing was switched, the running version stays',
    );
    expect(slow.out).toContain('  migrate | Applying migration 0042');
    expect(slow.switched).toBe('0');
    const gone = run(t, 'OVERRIDE=/dev/null; dc() { :; }; run_job migrate');
    expect(gone.code).toBe(1);
    expect(gone.err).toContain('AOM: the one-time job migrate has no container after it was started');
  });

  it('a job that cannot start stops the deploy before the switch', () => {
    const t = script(LIST);
    const r = run(t, '@STEP'.replace('@STEP', 'dc() { case "$3" in up) return 1 ;; esac; :; }; @STEP'), {
      previous: OLD,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain('AOM: the one-time job migrate did not start (see the compose error above)');
    expect(r.switched).toBe('0');
  });

  it('job_image: the same build or the same image as the app gives the new tag; its own image gives nothing', () => {
    const t = script(LIST);
    expect(run(t, 'echo "[$(job_image migrate)] [$(job_image seed)] [$(job_image init)]"').out).toBe(
      `[${TAG}] [] []`,
    );
    const sameImage = CONFIG.replace(
      '  seed:\n    image: "flyway/flyway:10"',
      '  seed:\n    image: shop-app',
    );
    expect(run(t, 'job_image seed', { config: sameImage }).out).toBe(TAG);
    const otherTarget = CONFIG.replace(
      '  migrate:\n    build:\n      context: /srv/shop\n      dockerfile: Dockerfile',
      '  migrate:\n    build:\n      context: /srv/shop\n      dockerfile: Dockerfile\n      target: tools',
    );
    expect(run(t, 'job_image migrate', { config: otherTarget }).out).toBe('');
    expect(run(t, 'job_image_shown seed').out).toBe('its own image flyway/flyway:10');
  });

  it('job_image with other rebuilt parts: a job that shares the build of one of them runs with that part’s tag', () => {
    const t = script(['migrate'], { alsoRebuild: [{ service: 'worker', imageName: 'aom-uat-worker' }] });
    expect(t).toContain(`if same_build "$1" "$SERVICE_2"; then printf '%s' "$TAG_2"; return 0; fi`);
    expect(t).toContain(
      'job_needed() {\n  [ "$PREVIOUS" = "$TAG" ] && [ "$PREVIOUS_2" = "$TAG_2" ] && [ "$(job_record "$1")" = "exited 0 $TAG" ] && return 1',
    );
    const config = CONFIG.replace(
      '  proxy:',
      '  worker:\n    build:\n      context: /srv/worker\n  proxy:',
    ).replace(
      '  migrate:\n    build:\n      context: /srv/shop\n      dockerfile: Dockerfile',
      '  migrate:\n    build:\n      context: /srv/worker',
    );
    expect(
      run(t, 'job_image migrate', {
        config,
        pre: 'SERVICE_2=worker; TAG_2=aom-uat-worker:aaaaaaaaaaaa; PREVIOUS_2=',
      }).out,
    ).toBe('aom-uat-worker:aaaaaaaaaaaa');
  });

  it('the dry run lists the jobs in order between the build and the restart, a skipped one, and the unticked ones', () => {
    const t = script(['migrate', 'seed']);
    const r = run(t, '@STEP', {
      dryRun: true,
      previous: TAG,
      states: { seed: 'exited 0' },
      labels: { seed: TAG },
    });
    expect(r.code).toBe(0);
    expect(r.out.split('\n')).toEqual([
      'would: build $TAG from the approved version (nothing is switched yet)'.replace('$TAG', TAG),
      `would: run the one-time job migrate once with ${TAG}, after the steps above and before the new version starts`,
      `would: skip the one-time job seed: it already ran for ${TAG}`,
      'would: restart only app (nothing else is stopped)',
      'would: not run init: a one-time service that is not ticked',
    ]);
    expect(r.calls).toEqual([]);
  });

  it('the dry run with a list but no ticked job, and without a list: today’s line, then every one-time service as not run', () => {
    const r = run(script(['proxy']), '@STEP', { dryRun: true });
    expect(r.out.split('\n')).toEqual([
      'would: build $TAG from the approved version and restart only $SERVICE (nothing else is stopped)'
        .replace('$TAG', TAG)
        .replace('$SERVICE', 'app'),
      'would: not run init: a one-time service that is not ticked',
      'would: not run migrate: a one-time service that is not ticked',
      'would: not run seed: a one-time service that is not ticked',
    ]);
    const noList = run(script(), '@STEP', { dryRun: true });
    expect(noList.out.split('\n').slice(1)).toEqual([
      'would: not run init: a one-time service that is not ticked',
      'would: not run migrate: a one-time service that is not ticked',
      'would: not run seed: a one-time service that is not ticked',
    ]);
  });

  it('a list without a ticked job restarts the app exactly as before', () => {
    const r = run(script(['proxy']), '@STEP');
    expect(r.code).toBe(0);
    expect(r.calls).toEqual(['UP app']);
    expect(script(['proxy'])).toContain(
      '  else\n    SWITCHED=1\n    dc -f "$OVERRIDE" up -d --build --no-deps "$SERVICE"\n  fi',
    );
  });

  it('the already-deployed shortcut waits for a job that has not run for this version, and names the skipped ones', () => {
    const t = script(LIST);
    expect(t).toMatch(
      /if \[ "\$PREVIOUS" = "\$TAG" \] && healthy && no_companion_missing && no_job_pending; then\n {2}say_jobs_skipped\n {2}say "already deployed/,
    );
    const pending = (labels: Record<string, string>) =>
      run(t, 'if no_job_pending; then say_jobs_skipped; echo SHORTCUT; else echo PENDING; fi', {
        previous: TAG,
        states: { migrate: 'exited 0', seed: 'exited 0' },
        labels,
      }).out;
    expect(pending({ migrate: TAG, seed: OLD })).toBe('PENDING');
    expect(pending({ migrate: TAG, seed: TAG })).toBe(
      [
        `skipped the one-time job migrate: it already ran for ${TAG}`,
        `skipped the one-time job seed: it already ran for ${TAG}`,
        'SHORTCUT',
      ].join('\n'),
    );
    // without a list the shortcut is as before
    expect(script()).toMatch(
      /if \[ "\$PREVIOUS" = "\$TAG" \] && healthy && no_companion_missing; then\n {2}say "already/,
    );
  });

  it('a job is never a missing companion, so the tail never starts it', () => {
    const t = script(LIST);
    expect(
      run(t, 'find_missing_companions; echo "[${missing_cs[*]:-}]"', { states: { proxy: 'running 0' } }).out,
    ).toBe('[]');
    expect(run(t, 'find_missing_companions; echo "[${missing_cs[*]:-}]"').out).toBe('[proxy]');
    expect(t).not.toContain('companion_ok');
    expect(t).not.toContain('wait_one_shot');
  });

  it('with build settings: the jobs run after every build and before the switch', () => {
    const t = script(LIST, { build: { target: 'runtime' } });
    const step = t.slice(t.indexOf('# step 2: '), t.indexOf('\n# the end'));
    const at = (s: string) => {
      const i = step.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(at('build "$SERVICE" </dev/null')).toBeLessThan(at('  pick_jobs'));
    expect(at('  pick_jobs')).toBeLessThan(at('for s in "${RUN_JOBS[@]}"; do run_job "$s"; done'));
    expect(at('for s in "${RUN_JOBS[@]}"; do run_job "$s"; done')).toBeLessThan(at('  SWITCHED=1'));
    expect(step).toContain('if job_needed "$s"; then');
    expect(step).toContain('would "not run $s: a one-time service that is not ticked"');
  });

  it('the generated scripts are valid bash', () => {
    for (const t of [
      script(LIST),
      script(),
      script(['proxy']),
      script(LIST, { build: { target: 'runtime' } }),
    ]) {
      const r = spawnSync('bash', ['-n'], { input: t, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
    }
  });

  it('same input, same bytes', () => {
    expect(script(LIST)).toBe(script(LIST));
  });
});

describe('SVC_BUILD_AWK', () => {
  const parse = (config: string) =>
    spawnSync('awk', [SVC_BUILD_AWK], { input: config, encoding: 'utf8' })
      .stdout.trim()
      .split('\n')
      .filter(Boolean);

  it('prints the image and the build keys of every service, quotes removed', () => {
    expect(parse(CONFIG)).toEqual([
      'app build.context /srv/shop',
      'app build.dockerfile Dockerfile',
      'app image shop-app',
      'init image busybox',
      'migrate build.context /srv/shop',
      'migrate build.dockerfile Dockerfile',
      'proxy image caddy:2',
      'seed image flyway/flyway:10',
    ]);
  });

  it('reads a short build, skips deeper keys and block scalars, and ignores everything outside services', () => {
    const config = [
      'services:',
      '  a:',
      '    build: .',
      '    environment:',
      '      image: not-this',
      '      NOTE: |',
      '        image: nor-this',
      '  b:',
      '    build:',
      '      args:',
      '        target: not-this',
      '      context: "/x"',
      "      target: 'tools'",
      '    image: |',
      '      odd',
      'volumes:',
      '  image: no',
      '',
    ].join('\n');
    expect(parse(config)).toEqual(['a build.context .', 'b build.context /x', 'b build.target tools']);
  });
});

describe('earlier scripts and plain words', () => {
  it('the script that ran a listed job only until it succeeded once is recognised as an earlier one', () => {
    const r = compiled(LIST);
    const env = r.setup.environments.find((e) => e.name === 'uat') as SetupEnv;
    const earlier = earlierScriptsOf(r.setup, env);
    expect(earlier).toHaveLength(2);
    const onceEver = earlier[1] as string;
    expect(onceEver).not.toBe(scriptOf(r));
    expect(onceEver).toContain('companion_ok "$s" || missing_cs+=("$s")');
    expect(onceEver).toContain('say "ran one-time service $s (exit code 0)"');
    expect(onceEver).not.toContain('run_job');
    expect(onceEver).not.toContain('not ticked');
  });

  it('the restart step says what happens to the ticked one-time jobs, only when there is a list', () => {
    const r = compiled(LIST);
    const env = r.setup.environments.find((e) => e.name === 'uat') as SetupEnv;
    const up = env.steps.find((s) => s.kind === 'compose_up_local');
    if (!up) throw new Error('no restart step');
    expect(describeSetupStep(up, env)).toContain(
      'Ticked services that run once (such as a migration) run first, once for each new version, with that version; if one fails, the update stops and the running version stays.',
    );
    const plain = compiled();
    const plainEnv = plain.setup.environments.find((e) => e.name === 'uat') as SetupEnv;
    const plainUp = plainEnv.steps.find((s) => s.kind === 'compose_up_local');
    if (!plainUp) throw new Error('no restart step');
    expect(describeSetupStep(plainUp, plainEnv)).toBe(
      'Rebuild and restart only "app" on this computer, from the approved version (nothing else is stopped).',
    );
  });
});
