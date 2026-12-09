import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  compileSetup,
  describeSetupStep,
  ENV_RECORD_AWK,
  ENV_RESTORE_AWK,
  ENV_SWITCH_AWK,
  localAdoptEnv,
  parseSetup,
  type SetupEnv,
  sshShipEnv,
} from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(here, 'fixtures', 'setup', 'methods');

function golden(name: string, actual: string): void {
  const file = join(GOLDEN, name);
  if (process.env.UPDATE_GOLDEN === '1') {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, actual);
  }
  expect(existsSync(file), `missing golden file ${name}`).toBe(true);
  expect(actual).toBe(readFileSync(file, 'utf8'));
}

const base = {
  name: 'production',
  label: 'Live site',
  target: 'flow5-server',
  host: 'flow5-server',
  composeFile: '/home/administrator/demo/flow5-full/compose.yaml',
  composeProject: 'demo-flow5-remote',
  service: 'demo-server',
  imageName: 'demo-server',
  healthUrl: 'http://192.168.1.13:5500/ready',
  database: { service: 'postgres', dir: '/home/administrator/demo/flow5-full/backups' },
};

type Method = 'ship' | 'build_on_server' | 'registry';
type Part = { service: string; imageName: string; imageVar?: string };

const MIXED: Part[] = [
  { service: 'worker', imageName: 'demo-worker', imageVar: 'WORKER_IMAGE' },
  { service: 'cron', imageName: 'demo-cron' },
];

/** A server with several rebuilt services; `appVar` is the app's line, the parts may carry their own. */
function env(method: Method, appVar: string | undefined, parts: Part[], over: Record<string, unknown> = {}) {
  const e = sshShipEnv({
    ...base,
    method,
    ...(method === 'registry' ? { registry: '192.168.1.11:5000' } : {}),
    ...(appVar ? { imageVar: appVar } : {}),
    envSwitch: !!appVar || parts.some((p) => p.imageVar !== undefined),
    ...over,
  });
  return { ...e, app: { ...e.app, alsoRebuild: parts } } as SetupEnv;
}

const issues = (e: unknown) => {
  const r = compileSetup({ environments: [e] });
  return r.ok ? [] : r.issues;
};
const script = (e: unknown) => {
  const r = compileSetup({ environments: [e] });
  if (!r.ok) throw new Error(r.issues.join('; '));
  return (r.files.find((f) => f.path === 'scripts/production.sh') as { content: string }).content;
};
const bashOk = (c: string) => spawnSync('bash', ['-n'], { input: c, encoding: 'utf8' }).status === 0;
const METHODS: Method[] = ['ship', 'build_on_server', 'registry'];

describe('several rebuilt services with their own settings lines: validation', () => {
  it.each(METHODS)('%s: lines on the app and a part, a part without a line, are accepted', (m) => {
    const e = env(m, 'DEMO_IMAGE', MIXED);
    expect(issues(e)).toEqual([]);
    const kinds = e.steps.map((s) => s.kind);
    expect(kinds).toContain('set_image_var');
    expect(kinds).toContain('env_backup');
    expect(kinds).not.toContain('write_override');
  });

  it('only a part with a line (the app in the override) is accepted, with the settings-file backup', () => {
    expect(issues(env('ship', undefined, MIXED))).toEqual([]);
  });

  it('the override step with a line, and the .env step with none, are refused', () => {
    const wrong = env('ship', undefined, MIXED, { envSwitch: false });
    expect(issues(wrong).join()).toMatch(/override file step does not belong here/);
    const none = env('ship', undefined, [{ service: 'worker', imageName: 'demo-worker' }], {
      envSwitch: true,
    });
    expect(issues(none).join()).toMatch(/the step that edits .env does not belong here/);
  });

  it.each(['worker-image', '', 'lower'])('a bad name (%j) is refused, naming the service', (v) => {
    const out = issues(
      env('ship', undefined, [{ service: 'worker', imageName: 'demo-worker', imageVar: v }]),
    );
    expect(out.filter((x) => x.includes('"worker"'))).toHaveLength(1);
    expect(out.join()).toMatch(/"worker": the settings line .* is not a valid name/);
  });

  it('two services on the same line are refused, naming both', () => {
    const app = issues(
      env('ship', 'DEMO_IMAGE', [{ service: 'worker', imageName: 'demo-worker', imageVar: 'DEMO_IMAGE' }]),
    );
    expect(app.join()).toContain(
      '"worker" uses the settings line DEMO_IMAGE, which "demo-server" already uses: each part needs its own line.',
    );
    const parts = issues(
      env('ship', undefined, [
        { service: 'worker', imageName: 'demo-worker', imageVar: 'W_IMAGE' },
        { service: 'cron', imageName: 'demo-cron', imageVar: 'W_IMAGE' },
      ]),
    );
    expect(parts.join()).toContain('"cron" uses the settings line W_IMAGE, which "worker" already uses');
  });

  it('a line per part on this computer is refused', () => {
    const e = localAdoptEnv({
      name: 'uat',
      label: 'Test',
      target: 'uat',
      composeFile: '~/app/docker-compose.yml',
      service: 'app',
      imageName: 'app',
    });
    const withPart = {
      ...e,
      app: { ...e.app, alsoRebuild: [{ service: 'worker', imageName: 'app-worker', imageVar: 'W_IMAGE' }] },
    };
    expect(issues(withPart).join()).toContain('A settings line per part is only used on a server.');
  });

  it('a stored setup without any line on its parts parses as before', () => {
    const e = env('ship', undefined, [{ service: 'worker', imageName: 'demo-worker' }]);
    const r = parseSetup({ environments: [e] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.setup.environments[0]?.app.alsoRebuild?.[0]).not.toHaveProperty('imageVar');
  });
});

describe('several rebuilt services with their own settings lines: the script', () => {
  it.each(METHODS)('%s: lines and override switched together after both are recorded', (m) => {
    const c = script(env(m, 'DEMO_IMAGE', MIXED));
    expect(bashOk(c)).toBe(true);
    expect(c).toContain("\nIMAGE_VAR='DEMO_IMAGE'\nIMAGE_VAR_2='WORKER_IMAGE'\nIMAGE_VAR_3=''\n");
    expect(c).toContain('"$SERVICE_2" "$IMAGE_VAR_2" "$SERVICE_3" "$IMAGE_VAR_3" <<\'AOM_REMOTE\'');
    expect(c).toContain('say "settings point at ($SERVICE_2): ${CURRENT_2:-nothing}"');
    expect(c).not.toContain('CURRENT_3');
    expect(c).toContain('[ "$CURRENT_IMAGE" = "$TAG" ] && [ "$CURRENT_2" = "$TAG_2" ] && healthy; then');
    const rec = c.indexOf('  record_previous "$SERVICE"');
    const snap = c.indexOf('  record_switch_state "$IMAGE_VAR" "$IMAGE_VAR_2" || die');
    const sw = c.indexOf('  SWITCHED=1\n  switch_many');
    expect(rec).toBeGreaterThan(0);
    expect(rec).toBeLessThan(snap);
    expect(snap).toBeLessThan(sw);
    expect(c).toContain(
      'switch_many 2 "$IMAGE_VAR" "$TAG" "$IMAGE_VAR_2" "$TAG_2" "$SERVICE_3" "$TAG_3" || die',
    );
    expect(c).not.toContain('write_override_many "$SERVICE"');
    const restarted = c.indexOf('  RESTARTED=1\n  if ! compose_up_remote_many 0');
    expect(restarted).toBeGreaterThan(sw);
    expect(c).toContain('if restore_switch_state "$IMAGE_VAR" "$IMAGE_VAR_2"; then');
    expect(c).toContain('if restore_switch_state "$IMAGE_VAR" "$IMAGE_VAR_2" && {');
    // never more than the named services are touched, and .env is never printed
    expect(c).not.toMatch(/compose[^\n]*\b(down|rm|stop|kill)\b|--remove-orphans|--volumes|prune/);
    for (const line of c.split('\n').filter((l) => /\bup -d\b/.test(l))) expect(line).toContain('--no-deps');
    expect(c).not.toMatch(/(cat|echo|printf)[^\n]*"\$envf"/);
    for (const part of c.split(/\n# step \d+: /).slice(1))
      expect(part.split('\n# the end')[0], part.slice(0, 60)).toMatch(/DRY_RUN|dry/);
  });

  it('every service with a line: nothing for the override (the file is removed)', () => {
    const c = script(
      env('ship', 'DEMO_IMAGE', [
        { service: 'worker', imageName: 'demo-worker', imageVar: 'WORKER_IMAGE' },
        { service: 'cron', imageName: 'demo-cron', imageVar: 'CRON_IMAGE' },
      ]),
    );
    expect(bashOk(c)).toBe(true);
    expect(c).toContain(
      'switch_many 3 "$IMAGE_VAR" "$TAG" "$IMAGE_VAR_2" "$TAG_2" "$IMAGE_VAR_3" "$TAG_3" || die',
    );
    expect(c).toContain('remove $APP_DIR/docker-compose.guildwise.yml if it is there');
  });

  it('rollback switched off: the files are still put back before a restart', () => {
    const e = { ...env('ship', 'DEMO_IMAGE', MIXED), rollback: false };
    const c = script(e);
    expect(bashOk(c)).toBe(true);
    expect(c).toContain('if restore_switch_state "$IMAGE_VAR" "$IMAGE_VAR_2"; then');
    expect(c).toContain('automatic rollback is switched off');
  });

  it('step texts name the lines and the override parts; single texts are unchanged', () => {
    const e = env('ship', 'DEMO_IMAGE', MIXED);
    const t = describeSetupStep({ kind: 'set_image_var' }, e);
    expect(t).toContain('only the DEMO_IMAGE, WORKER_IMAGE lines of its settings file (.env) change');
    expect(t).toContain('and "cron" is named in docker-compose.guildwise.yml');
    expect(describeSetupStep({ kind: 'compose_up_remote' }, e)).toContain('from your own compose files');
    const single = sshShipEnv({ ...base, imageVar: 'DEMO_IMAGE' });
    expect(describeSetupStep({ kind: 'compose_up_remote' }, single)).toBe(
      'Restart only "demo-server" on the server (nothing else is stopped).',
    );
  });

  it('golden files: copy-envvar-many.sh, build-on-server-envvar-many.sh, registry-envvar-many.sh', () => {
    golden('copy-envvar-many.sh', script(env('ship', 'DEMO_IMAGE', MIXED)));
    golden('build-on-server-envvar-many.sh', script(env('build_on_server', 'DEMO_IMAGE', MIXED)));
    golden('registry-envvar-many.sh', script(env('registry', 'DEMO_IMAGE', MIXED)));
  });
});

// ---------------------------------------------------------------------------------------------- the awk programs

const AWKS = ['mawk', 'gawk', 'busybox'].filter(
  (a) => spawnSync('sh', ['-c', `command -v ${a}`], { encoding: 'utf8' }).status === 0,
);

function runAwk(awk: string, prog: string, files: string[], envv: Record<string, string>, fs?: string) {
  const [cmd, ...pre] = awk === 'busybox' ? ['busybox', 'awk'] : [awk];
  const r = spawnSync(cmd as string, [...pre, ...(fs ? ['-F', fs] : []), prog, ...files], {
    env: { ...process.env, ...envv },
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`${awk}: ${r.stderr}`);
  return r.stdout;
}

const ENV_TEXT = [
  '# the stack settings',
  '',
  'APP_IMAGE=demo-server:old',
  'APP_IMAGE_TAG=keep-me',
  'SECRET="s3cr3t value"',
  '  export WORKER_IMAGE=demo-worker:old\r',
  "QUOTED='x y'",
  'APP_IMAGE=demo-server:dup',
  '',
].join('\n');

describe.each(AWKS)('the .env programs with %s', (awk) => {
  const dir = mkdtempSync(join(tmpdir(), 'aom-envawk-'));
  const envf = join(dir, '.env');
  const snapf = join(dir, 'env-lines');
  const vars = 'APP_IMAGE WORKER_IMAGE CRON_IMAGE';

  it('records only the named lines, switches only them, and restores the file byte for byte', () => {
    writeFileSync(envf, ENV_TEXT);
    const snap = runAwk(awk, ENV_RECORD_AWK, [envf], { VARS: vars });
    expect(snap).toBe(
      'APP_IMAGE\tAPP_IMAGE=demo-server:old\nWORKER_IMAGE\t  export WORKER_IMAGE=demo-worker:old\r\nAPP_IMAGE\tAPP_IMAGE=demo-server:dup\n',
    );
    expect(snap).not.toContain('s3cr3t');
    writeFileSync(snapf, snap);
    const switched = runAwk(awk, ENV_SWITCH_AWK, [envf], {
      PAIRS: 'APP_IMAGE=demo-server:new\nWORKER_IMAGE=demo-worker:new\nCRON_IMAGE=demo-cron:new\n',
    });
    expect(switched).toBe(
      [
        '# the stack settings',
        '',
        'APP_IMAGE=demo-server:new',
        'APP_IMAGE_TAG=keep-me',
        'SECRET="s3cr3t value"',
        '  export WORKER_IMAGE=demo-worker:new\r',
        "QUOTED='x y'",
        'APP_IMAGE=demo-server:new',
        'CRON_IMAGE=demo-cron:new',
        '',
      ].join('\n'),
    );
    writeFileSync(envf, switched);
    const back = runAwk(awk, ENV_RESTORE_AWK, [snapf, envf], { VARS: vars }, '\t');
    expect(back).toBe(ENV_TEXT);
  });

  it('an empty record (no line was there): the appended line is removed again', () => {
    writeFileSync(envf, 'A=1\n');
    const snap = runAwk(awk, ENV_RECORD_AWK, [envf], { VARS: 'W_IMAGE' });
    expect(snap).toBe('');
    writeFileSync(snapf, snap);
    const switched = runAwk(awk, ENV_SWITCH_AWK, [envf], { PAIRS: 'W_IMAGE=w:1\n' });
    expect(switched).toBe('A=1\nW_IMAGE=w:1\n');
    writeFileSync(envf, switched);
    expect(runAwk(awk, ENV_RESTORE_AWK, [snapf, envf], { VARS: 'W_IMAGE' }, '\t')).toBe('A=1\n');
  });

  it('a recorded line that was removed in between is put back; a missing final newline is added', () => {
    writeFileSync(envf, 'A=1\nW_IMAGE=w:0');
    const snap = runAwk(awk, ENV_RECORD_AWK, [envf], { VARS: 'W_IMAGE' });
    writeFileSync(snapf, snap);
    writeFileSync(envf, 'A=1\n');
    expect(runAwk(awk, ENV_RESTORE_AWK, [snapf, envf], { VARS: 'W_IMAGE' }, '\t')).toBe('A=1\nW_IMAGE=w:0\n');
  });
});

it('at least one awk besides the default is tested', () => {
  expect(AWKS.length).toBeGreaterThan(0);
});
