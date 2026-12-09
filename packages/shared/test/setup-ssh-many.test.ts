import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildCommandLines,
  compileSetup,
  describeSetupStep,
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

const EXTRA = [
  { service: 'worker', imageName: 'demo-worker' },
  { service: 'cron', imageName: 'demo-cron' },
];

function many(
  n: number,
  method: 'ship' | 'build_on_server' | 'registry',
  extra: Record<string, unknown> = {},
  opts: { registryPush?: boolean } = {},
): SetupEnv {
  const env = sshShipEnv({
    ...base,
    method,
    ...(method === 'registry' ? { registry: '192.168.1.11:5000' } : {}),
    ...opts,
  });
  return {
    ...env,
    app: { ...env.app, ...(n > 0 ? { alsoRebuild: EXTRA.slice(0, n) } : {}), ...extra },
  } as SetupEnv;
}

const compile = (env: unknown) => {
  const r = compileSetup({ environments: [env] });
  if (!r.ok) throw new Error(r.issues.join('; '));
  return r;
};
const issues = (env: unknown) => {
  const r = compileSetup({ environments: [env] });
  return r.ok ? [] : r.issues;
};
const script = (env: unknown) =>
  (compile(env).files.find((f) => f.path === 'scripts/production.sh') as { content: string }).content;
const bashOk = (c: string) => spawnSync('bash', ['-n'], { input: c, encoding: 'utf8' }).status === 0;

describe('a server with several rebuilt services: validation', () => {
  it.each([1, 2] as const)('accepts %i extra services (ship and build on the server)', (n) => {
    expect(issues(many(n, 'ship'))).toEqual([]);
    expect(issues(many(n, 'build_on_server'))).toEqual([]);
  });

  it.each([1, 2] as const)('accepts %i extra services with the registry method (build here or CI)', (n) => {
    expect(issues(many(n, 'registry'))).toEqual([]);
    expect(issues(many(n, 'registry', {}, { registryPush: false }))).toEqual([]);
  });

  it('refuses a settings line (also with a registry); accepts the registry method and build settings of an extra with build on the server', () => {
    const withVar = sshShipEnv({ ...base, imageVar: 'DEMO_IMAGE' });
    const a = { ...withVar, app: { ...withVar.app, alsoRebuild: EXTRA.slice(0, 1) } };
    expect(issues(a).join()).toMatch(/settings line DEMO_IMAGE is not used/);

    const reg = sshShipEnv({ ...base, method: 'registry', registry: '192.168.1.11:5000' });
    const b = { ...reg, app: { ...reg.app, alsoRebuild: EXTRA.slice(0, 1) } };
    expect(issues(b)).toEqual([]);

    const regVar = sshShipEnv({
      ...base,
      method: 'registry',
      registry: '192.168.1.11:5000',
      imageVar: 'DEMO_IMAGE',
    });
    const d = { ...regVar, app: { ...regVar.app, alsoRebuild: EXTRA.slice(0, 1) } };
    expect(issues(d).join()).toMatch(/settings line DEMO_IMAGE is not used/);

    const c = many(1, 'build_on_server', {
      alsoRebuild: [{ service: 'worker', imageName: 'demo-worker', build: { target: 'worker' } }],
    });
    expect(issues(c)).toEqual([]);
  });
});

describe('a server with several rebuilt services: the script', () => {
  const cases = [
    [1, 'ship'],
    [2, 'ship'],
    [1, 'build_on_server'],
    [2, 'build_on_server'],
  ] as const;

  it.each(cases)(
    '%i extra service(s), %s: valid bash, every service built, switched and checked',
    (n, method) => {
      const c = script(many(n, method));
      expect(bashOk(c)).toBe(true);
      const suffixes = ['', '_2', '_3'].slice(0, n + 1);
      for (const s of suffixes) {
        expect(c).toContain(`\nSERVICE${s}='`);
        expect(c).toContain(`"$TAG${s}"`);
      }
      // the previous images are recorded before the switch is marked, and one file names every image
      const rec = c.indexOf('record_previous "$SERVICE"');
      expect(rec).toBeGreaterThan(0);
      expect(rec).toBeLessThan(c.indexOf('SWITCHED=1\n  write_override_many'));
      const pairs = suffixes.map((s) => `"$SERVICE${s}" "$TAG${s}"`).join(' ');
      expect(c).toContain(`write_override_many ${pairs} ||`);
      expect(c).toContain(`wait_services_remote "$HEALTH_TIMEOUT" ${pairs}`);
      expect(c).toContain(`compose_up_remote_many 0 ${suffixes.map((s) => `"$SERVICE${s}"`).join(' ')}`);
      // the rollback names every service, and the reason is printed last
      expect(c).toContain('rollback_override_many');
      for (const s of suffixes) expect(c).toContain(`PAIRS+=("$SERVICE${s}" "$PREVIOUS${s}")`);
      expect(c).toContain('[ -z "$FAIL_MSG" ] || printf');
      expect(c).toContain('say "released: $SERVICE runs $TAG"');
      if (method === 'ship') {
        for (const s of suffixes) {
          expect(c).toContain(`docker save "$TAG${s}" | gzip | rsh 'gunzip | docker load' || die`);
          expect(c).toContain(
            `docker compose -p guildwise-build -f "$BUILD_DIR/override.yml" build "$SERVICE${s}"`,
          );
        }
      } else {
        expect(c.match(/the server could not build it; nothing was switched/g)?.length).toBe(n + 1);
        expect(c).not.toContain('docker save');
      }
      // never more than the named services are touched
      expect(c).not.toMatch(/compose[^\n]*\b(down|rm|stop|kill)\b|--remove-orphans|--volumes|prune/);
      for (const line of c.split('\n').filter((l) => /\bup -d\b/.test(l)))
        expect(line).toContain('--no-deps');
      // every step has a dry-run branch
      for (const part of c.split(/\n# step \d+: /).slice(1))
        expect(part.split('\n# the end')[0], part.slice(0, 60)).toMatch(/DRY_RUN|dry/);
    },
  );

  it('a service with a secret build argument: the value never reaches the script', () => {
    const env = many(1, 'ship', {
      alsoRebuild: [
        {
          service: 'worker',
          imageName: 'demo-worker',
          build: { args: [{ name: 'TOKEN', secret: 'DEMO_TOKEN' }] },
        },
      ],
    });
    const c = script(env);
    expect(c).toContain('export AOM_BA_2_1="${DEMO_TOKEN:-}"');
    expect(c).toContain('TOKEN=****');
    expect(c).not.toMatch(/DEMO_TOKEN=[^\s"]/);
    expect(bashOk(c)).toBe(true);
  });

  it('single service output does not get any of the new code', () => {
    const c = script(many(0, 'ship'));
    for (const word of [
      'FAIL_MSG',
      'write_override_many',
      'record_previous',
      'wait_services_remote',
      'RUNNING_2',
    ])
      expect(c).not.toContain(word);
  });

  it('golden files: copy-many.sh and build-on-server-many.sh', () => {
    golden('copy-many.sh', script(many(2, 'ship')));
    golden('build-on-server-many.sh', script(many(2, 'build_on_server')));
  });

  it('golden file: registry-many.sh', () => {
    golden('registry-many.sh', script(many(2, 'registry')));
  });
});

describe('a server with several rebuilt services: the registry method', () => {
  it.each([1, 2] as const)(
    '%i extra service(s): every image is pushed and pulled before anything is switched',
    (n) => {
      const c = script(many(n, 'registry'));
      expect(bashOk(c)).toBe(true);
      const suffixes = ['', '_2', '_3'].slice(0, n + 1);
      const services = ['demo-server', 'worker', 'cron'].slice(0, n + 1);
      expect(c).toContain('\nTAG="$REGISTRY/$TAG"\n');
      for (const s of suffixes.slice(1)) expect(c).toContain(`\nTAG${s}="$REGISTRY/$TAG${s}"\n`);
      const firstPull = c.indexOf('docker pull');
      const rec = c.indexOf('record_previous "$SERVICE"');
      const switched = c.indexOf('SWITCHED=1\n  write_override_many');
      expect(firstPull).toBeGreaterThan(0);
      suffixes.forEach((s, k) => {
        const push = c.indexOf(`docker push "$TAG${s}" || die "step `);
        expect(push, s).toBeGreaterThan(0);
        expect(push).toBeLessThan(firstPull);
        expect(c).toContain(`service ${services[k]}: could not upload $TAG${s}`);
        expect(c).toContain(`say "uploaded ($SERVICE${s}): $TAG${s}"`);
        const pull = c.indexOf(`rsh "docker pull$(rquote "$TAG${s}")" </dev/null || die "step `);
        expect(pull, s).toBeGreaterThan(0);
        expect(pull).toBeLessThan(rec);
        expect(c).toContain(`service ${services[k]}: the server could not download $TAG${s}`);
        expect(c).toContain(
          `docker compose -p guildwise-build -f "$BUILD_DIR/override.yml" build "$SERVICE${s}"`,
        );
      });
      expect(c.match(/docker push "/g)?.length).toBe(n + 1);
      expect(c.match(/rsh "docker pull/g)?.length).toBe(n + 1);
      expect(c.match(/; nothing was switched"/g)?.length).toBeGreaterThanOrEqual(2 * (n + 1));
      expect(rec).toBeLessThan(switched);
      const pairs = suffixes.map((s) => `"$SERVICE${s}" "$TAG${s}"`).join(' ');
      expect(c).toContain(`write_override_many ${pairs} ||`);
      expect(c).toContain('write_build_override');
      expect(c).not.toContain('docker login');
      expect(c).not.toContain('docker save');
      expect(c).not.toMatch(/compose[^\n]*\b(down|rm|stop|kill)\b|--remove-orphans|--volumes|prune/);
      for (const line of c.split('\n').filter((l) => /\bup -d\b/.test(l)))
        expect(line).toContain('--no-deps');
      for (const part of c.split(/\n# step \d+: /).slice(1))
        expect(part.split('\n# the end')[0], part.slice(0, 60)).toMatch(/DRY_RUN|dry/);
    },
  );

  it('the CI variant (no build here): one pull per service, no build, no push', () => {
    const c = script(many(2, 'registry', {}, { registryPush: false }));
    expect(bashOk(c)).toBe(true);
    expect(c).not.toMatch(/docker build|compose[^\n]* build |docker push|write_build_override/);
    expect(c.match(/rsh "docker pull/g)?.length).toBe(3);
    expect(c).toContain('\nTAG_3="$REGISTRY/$TAG_3"\n');
  });
});

describe('a server with several rebuilt services: preview texts', () => {
  it('buildCommandLines has one line per service for both methods', () => {
    const ship = buildCommandLines(many(2, 'ship'));
    expect(ship.map((l) => l.service)).toEqual(['demo-server', 'worker', 'cron']);
    expect(ship[1]?.command).toContain('docker compose -p guildwise-build -f <build override> build worker');
    const srv = buildCommandLines(many(1, 'build_on_server'));
    expect(srv.map((l) => l.service)).toEqual(['demo-server', 'worker']);
    expect(srv[1]?.command).toContain('(on the server)');
    expect(buildCommandLines(many(0, 'ship'))).toHaveLength(1);
    const reg = buildCommandLines(many(2, 'registry'));
    expect(reg.map((l) => l.service)).toEqual(['demo-server', 'worker', 'cron']);
    expect(reg[2]?.command).toContain('docker compose -p guildwise-build -f <build override> build cron');
  });

  it('registry step texts name every service; a single registry service keeps its texts', () => {
    const e = many(2, 'registry');
    for (const kind of ['push_image_registry', 'pull_image_ssh'] as const) {
      const t = describeSetupStep({ kind } as never, e);
      for (const svc of ['"demo-server"', '"worker"', '"cron"']) expect(t).toContain(svc);
      expect(t).toContain('nothing is switched');
    }
    expect(describeSetupStep({ kind: 'push_image_registry' }, e)).toContain('192.168.1.11:5000');
    const single = many(0, 'registry');
    for (const kind of ['push_image_registry', 'pull_image_ssh'] as const)
      expect(describeSetupStep({ kind } as never, single)).not.toContain('"demo-server"');
  });

  it('step texts name every service; a single service keeps its text', () => {
    const e = many(1, 'ship');
    for (const kind of ['build_image_local', 'write_override', 'compose_up_remote'] as const)
      expect(describeSetupStep({ kind } as never, e)).toContain('"worker"');
    const single = many(0, 'ship');
    expect(describeSetupStep({ kind: 'compose_up_remote' }, single)).toBe(
      'Restart only "demo-server" on the server (nothing else is stopped).',
    );
  });
});
