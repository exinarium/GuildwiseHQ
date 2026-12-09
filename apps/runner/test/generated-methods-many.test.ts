import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSetup, sshShipEnv } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { cleanupTmp, gitCommit, tmp } from './helpers.ts';

cleanupTmp();

/**
 * Several rebuilt services on a server (GWP-193), run for real against the fake docker (two state folders: this computer and the
 * server) and a fake ssh: every image is built and copied first, the running images are recorded on the server, one override file
 * names every new image, they are restarted together, and when anything fails every service goes back to the image it ran before.
 */

const here = dirname(fileURLToPath(import.meta.url));
const COMMIT = 'bcd474e3c3c4ae5f1b2aa1fdd0d39f4c55b90b36';
const SHORT = COMMIT.slice(0, 12);
const COMMIT2 = '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807';
const SHORT2 = COMMIT2.slice(0, 12);
const OLD_APP = 'demo-server:old-app-000000';
const OLD_WORKER = 'demo-worker:old-worker-000000';

interface W {
  root: string;
  appDir: string;
  checkout: string;
  server: string;
  local: string;
  env: NodeJS.ProcessEnv;
  calls: (side: 'server' | 'local') => string[];
  cid: (svc: string) => string;
  image: (svc: string) => string;
}

function world(): W {
  const root = tmp('aom-many-');
  const home = join(root, 'home');
  const appDir = join(root, 'srv-home', 'app', 'flow');
  const checkout = join(root, 'checkout');
  const bin = join(root, 'bin');
  const server = join(root, 'state-server');
  const local = join(root, 'state-local');
  for (const d of [
    home,
    appDir,
    checkout,
    bin,
    server,
    local,
    join(server, 'c'),
    join(server, 'images'),
    join(local, 'images'),
  ])
    mkdirSync(d, { recursive: true });
  writeFileSync(join(checkout, 'Dockerfile'), 'FROM scratch\n');
  writeFileSync(join(checkout, 'app.js'), 'console.log(1)\n');
  gitCommit(checkout);
  const put = (name: string, from: string) => {
    writeFileSync(join(bin, name), readFileSync(join(here, 'fixtures', from), 'utf8'));
    chmodSync(join(bin, name), 0o755);
  };
  put('docker', 'fake-flow-docker.sh');
  put('ssh', 'fake-ssh.sh');
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/bash\nif [ -f "$FAKE_ROOT/unhealthy" ] && [ "$(sed -n 2p "$FAKE_STATE_REMOTE/c/demo-server")" = "$(cat "$FAKE_ROOT/unhealthy")" ]; then printf 500; else printf 200; fi\n`,
  );
  chmodSync(join(bin, 'curl'), 0o755);
  const files = join(appDir, 'compose.yaml');
  writeFileSync(
    files,
    `services:\n  demo-server:\n    image: ${OLD_APP}\n    ports:\n      - "5500:500"\n  worker:\n    image: ${OLD_WORKER}\n  postgres:\n    image: postgres:18\n`,
  );
  const seed = (svc: string, id: string, image: string, port = '') =>
    writeFileSync(join(server, 'c', svc), `${id}\n${image}\ndemo-flow5-remote\n${files}\n${port}\n`);
  seed('demo-server', 'app-old-cid', OLD_APP, '5500');
  seed('worker', 'worker-old-cid', OLD_WORKER);
  seed('postgres', 'db-cid-1', 'postgres:18');
  for (const i of [OLD_APP, OLD_WORKER]) writeFileSync(join(server, 'images', i.replace(/[/:@]/g, '_')), i);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    TMPDIR: root,
    XDG_RUNTIME_DIR: root,
    FAKE_ROOT: root,
    FAKE_STATE: local,
    FAKE_STATE_REMOTE: server,
    BASH_ENV: join(here, 'fixtures', 'fake-sleep.sh'),
    AOM_DEPLOY_COMMIT: COMMIT,
    AOM_DEPLOY_CHECKOUT: checkout,
    AOM_DEPLOY_APP_URL: 'http://127.0.0.1:5500',
    AOM_DEPLOY_DRY_RUN: '0',
    AOM_DEPLOY_HOST: 'e2e-flow',
    AOM_DEPLOY_SSH: join(bin, 'ssh'),
    FAKE_REGISTRY_FILE: join(root, 'registry.txt'),
  };
  const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
  return {
    root,
    appDir,
    checkout,
    server,
    local,
    env,
    calls: (side) => read(join(side === 'server' ? server : local, 'calls.log')),
    cid: (svc) => read(join(server, 'c', svc))[0] ?? '',
    image: (svc) => read(join(server, 'c', svc))[1] ?? '',
  };
}

const REG = '192.168.1.11:5000';

const flow = (
  w: W,
  method: 'ship' | 'build_on_server' | 'registry' = 'ship',
  opts: { registryPush?: boolean } = {},
) => {
  const env = sshShipEnv({
    ...(method === 'registry' ? { registry: REG } : {}),
    ...opts,
    name: 'live',
    label: 'Live site',
    target: 'flow5-server',
    host: 'e2e-flow',
    composeFile: join(w.appDir, 'compose.yaml'),
    composeProject: 'demo-flow5-remote',
    service: 'demo-server',
    imageName: 'demo-server',
    healthUrl: 'http://127.0.0.1:5500/ready',
    method,
    database: { service: 'postgres', dir: join(w.appDir, 'backups') },
  });
  return { ...env, app: { ...env.app, alsoRebuild: [{ service: 'worker', imageName: 'demo-worker' }] } };
};

function script(env: unknown): string {
  const c = compileSetup({ environments: [env] });
  if (!c.ok) throw new Error(c.issues.join('; '));
  return (c.files.find((f) => f.path === 'scripts/live.sh') as { content: string }).content;
}

function run(w: W, content: string, over: Record<string, string> = {}) {
  const file = join(w.root, 'deploy.sh');
  writeFileSync(file, content, { mode: 0o755 });
  const r = spawnSync('bash', [file], { env: { ...w.env, ...over }, encoding: 'utf8', timeout: 90_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const override = (w: W) => join(w.appDir, 'docker-compose.guildwise.yml');
const record = (w: W, short = SHORT) => join(w.appDir, `.guildwise-previous-before-${short}`);
const lastAom = (out: string) =>
  out
    .split('\n')
    .filter((l) => l.startsWith('AOM:'))
    .pop() ?? '';
const untouched = (w: W) => {
  expect(w.cid('postgres')).toBe('db-cid-1');
};

describe('several rebuilt services on a server: copy from this computer', () => {
  it('a dry run changes nothing and names every service', () => {
    const w = world();
    const r = run(w, script(flow(w)), { AOM_DEPLOY_DRY_RUN: '1' });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('would: build worker');
    expect(r.out).toContain('would: copy demo-worker:');
    expect(existsSync(override(w))).toBe(false);
    expect(existsSync(record(w))).toBe(false);
    expect(w.cid('worker')).toBe('worker-old-cid');
  });

  it('a real release: both images built here and copied, the old images recorded, one override names both, both restarted', () => {
    const w = world();
    const r = run(w, script(flow(w)));
    expect(r.code, r.out).toBe(0);
    expect(w.image('demo-server')).toBe(`demo-server:${SHORT}`);
    expect(w.image('worker')).toBe(`demo-worker:${SHORT}`);
    const ov = readFileSync(override(w), 'utf8');
    expect(ov).toContain(`image: "demo-server:${SHORT}"`);
    expect(ov).toContain(`image: "demo-worker:${SHORT}"`);
    const rec = readFileSync(record(w), 'utf8');
    expect(rec).toContain(`demo-server=${OLD_APP}`);
    expect(rec).toContain(`worker=${OLD_WORKER}`);
    expect(r.out).toContain(`released: demo-server runs demo-server:${SHORT}`);
    expect(r.out).toContain(`released: worker runs demo-worker:${SHORT}`);
    untouched(w);
    const server = w.calls('server');
    expect(server.some((c) => /up -d --no-deps --no-build demo-server worker/.test(c))).toBe(true);
    expect(server.some((c) => /\b(down|rm|stop|kill)\b/.test(c))).toBe(false);
    expect(w.calls('local').filter((c) => c.startsWith('docker save'))).toHaveLength(2);
  });

  it('a service that stays exited: both go back to their images, the override is removed, the last message names the service', () => {
    const w = world();
    writeFileSync(join(w.server, 'exited-worker'), `demo-worker:${SHORT}`);
    const r = run(w, script(flow(w)));
    expect(r.code, r.out).not.toBe(0);
    expect(w.image('demo-server')).toBe(OLD_APP);
    expect(w.image('worker')).toBe(OLD_WORKER);
    expect(existsSync(override(w))).toBe(false);
    expect(readFileSync(record(w), 'utf8')).toContain(`worker=${OLD_WORKER}`);
    expect(lastAom(r.out)).toContain('worker');
    expect(r.out).toContain('rolled back demo-server worker');
    untouched(w);
  });

  it('an unhealthy container after an earlier release: both go back through the override of the earlier release', () => {
    const w = world();
    expect(run(w, script(flow(w))).code).toBe(0);
    writeFileSync(join(w.server, 'unhealthy-worker'), `demo-worker:${SHORT2}`);
    const r = run(w, script(flow(w)), { AOM_DEPLOY_COMMIT: COMMIT2 });
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toMatch(/worker is unhealthy/);
    const ov = readFileSync(override(w), 'utf8');
    expect(ov).toContain(`image: "demo-server:${SHORT}"`);
    expect(ov).toContain(`image: "demo-worker:${SHORT}"`);
    expect(w.image('demo-server')).toBe(`demo-server:${SHORT}`);
    expect(w.image('worker')).toBe(`demo-worker:${SHORT}`);
  });

  it('the site not answering puts both back', () => {
    const w = world();
    writeFileSync(join(w.root, 'unhealthy'), `demo-server:${SHORT}`);
    const r = run(w, script(flow(w)));
    expect(r.code, r.out).not.toBe(0);
    expect(w.image('demo-server')).toBe(OLD_APP);
    expect(w.image('worker')).toBe(OLD_WORKER);
    expect(lastAom(r.out)).toContain('the site did not become healthy');
  });

  it('a copy that fails stops before anything is switched and names the service', () => {
    const w = world();
    writeFileSync(join(w.server, 'fail-load-demo-worker'), '1');
    const r = run(w, script(flow(w)));
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toContain('service worker: could not copy');
    expect(existsSync(override(w))).toBe(false);
    expect(existsSync(record(w))).toBe(false);
    expect(w.image('demo-server')).toBe(OLD_APP);
    expect(w.image('worker')).toBe(OLD_WORKER);
  });

  it('a build that fails here stops before anything is copied or switched', () => {
    const w = world();
    writeFileSync(join(w.local, 'fail-build-worker'), '1');
    const r = run(w, script(flow(w)));
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toContain('service worker: the build failed');
    expect(existsSync(record(w))).toBe(false);
    expect(w.image('demo-server')).toBe(OLD_APP);
  });

  it('going back to an earlier release (a rollback from the Environments page) restores both images without building or copying again', () => {
    const w = world();
    expect(run(w, script(flow(w))).code).toBe(0);
    expect(run(w, script(flow(w)), { AOM_DEPLOY_COMMIT: COMMIT2 }).code).toBe(0);
    expect(w.image('worker')).toBe(`demo-worker:${SHORT2}`);
    const saves = w.calls('local').filter((c) => c.startsWith('docker save')).length;
    const builds = w.calls('local').filter((c) => / build /.test(c)).length;
    const r = run(w, script(flow(w)));
    expect(r.code, r.out).toBe(0);
    expect(w.image('demo-server')).toBe(`demo-server:${SHORT}`);
    expect(w.image('worker')).toBe(`demo-worker:${SHORT}`);
    expect(w.calls('local').filter((c) => c.startsWith('docker save'))).toHaveLength(saves);
    expect(w.calls('local').filter((c) => / build /.test(c))).toHaveLength(builds);
    expect(readFileSync(override(w), 'utf8')).toContain(`demo-worker:${SHORT}`);
  });

  it('already running every new image: nothing is done', () => {
    const w = world();
    expect(run(w, script(flow(w))).code).toBe(0);
    const r = run(w, script(flow(w)));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('already deployed');
  });
});

describe('several rebuilt services on a server: build on the server', () => {
  it('the server builds both, one override names both, both restarted', () => {
    const w = world();
    const r = run(w, script(flow(w, 'build_on_server')));
    expect(r.code, r.out).toBe(0);
    expect(w.image('demo-server')).toBe(`demo-server:${SHORT}`);
    expect(w.image('worker')).toBe(`demo-worker:${SHORT}`);
    expect(readFileSync(record(w), 'utf8')).toContain(`worker=${OLD_WORKER}`);
    expect(w.calls('server').filter((c) => / build /.test(c))).toHaveLength(2);
    expect(w.calls('local').some((c) => c.startsWith('docker save'))).toBe(false);
    untouched(w);
  });

  it('a build that fails on the server stops before anything is switched and names the service', () => {
    const w = world();
    writeFileSync(join(w.server, 'fail-build-worker'), '1');
    const r = run(w, script(flow(w, 'build_on_server')));
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toContain('service worker: the server could not build it');
    expect(existsSync(override(w))).toBe(false);
    expect(existsSync(record(w))).toBe(false);
    expect(w.image('demo-server')).toBe(OLD_APP);
    expect(w.image('worker')).toBe(OLD_WORKER);
  });

  it('a container that exits after the restart puts both back', () => {
    const w = world();
    writeFileSync(join(w.server, 'exited-worker'), `demo-worker:${SHORT}`);
    const r = run(w, script(flow(w, 'build_on_server')));
    expect(r.code, r.out).not.toBe(0);
    expect(w.image('demo-server')).toBe(OLD_APP);
    expect(w.image('worker')).toBe(OLD_WORKER);
    expect(lastAom(r.out)).toContain('worker');
  });
});

describe('several rebuilt services on a server: pull from a registry', () => {
  const regFile = (w: W) => join(w.root, 'registry.txt');
  const nothingSwitched = (w: W) => {
    expect(existsSync(override(w))).toBe(false);
    expect(existsSync(record(w))).toBe(false);
    expect(w.cid('demo-server')).toBe('app-old-cid');
    expect(w.cid('worker')).toBe('worker-old-cid');
    expect(w.image('demo-server')).toBe(OLD_APP);
    expect(w.image('worker')).toBe(OLD_WORKER);
    untouched(w);
  };

  it('a real release: both images built here and pushed, the server pulls both, one override names both', () => {
    const w = world();
    const r = run(w, script(flow(w, 'registry')));
    expect(r.code, r.out).toBe(0);
    const local = w.calls('local');
    expect(local.some((c) => c.includes(`push ${REG}/demo-server:${SHORT}`))).toBe(true);
    expect(local.some((c) => c.includes(`push ${REG}/demo-worker:${SHORT}`))).toBe(true);
    const server = w.calls('server');
    expect(server.some((c) => c.includes(`pull ${REG}/demo-server:${SHORT}`))).toBe(true);
    expect(server.some((c) => c.includes(`pull ${REG}/demo-worker:${SHORT}`))).toBe(true);
    expect(w.image('demo-server')).toBe(`${REG}/demo-server:${SHORT}`);
    expect(w.image('worker')).toBe(`${REG}/demo-worker:${SHORT}`);
    const ov = readFileSync(override(w), 'utf8');
    expect(ov).toContain(`image: "${REG}/demo-server:${SHORT}"`);
    expect(ov).toContain(`image: "${REG}/demo-worker:${SHORT}"`);
    const rec = readFileSync(record(w), 'utf8');
    expect(rec).toContain(`demo-server=${OLD_APP}`);
    expect(rec).toContain(`worker=${OLD_WORKER}`);
    expect(r.out).toContain(`uploaded (demo-server): ${REG}/demo-server:${SHORT}`);
    expect(r.out).toContain(`uploaded (worker): ${REG}/demo-worker:${SHORT}`);
    expect(r.out).toContain(`released: worker runs ${REG}/demo-worker:${SHORT}`);
    expect(server.some((c) => /up -d --no-deps --no-build demo-server worker/.test(c))).toBe(true);
    expect(local.some((c) => c.startsWith('docker save'))).toBe(false);
    untouched(w);
  });

  it('a push that fails for the second service: nothing reaches the server, the message names the service', () => {
    const w = world();
    writeFileSync(join(w.local, 'fail-push-demo-worker'), '1');
    const r = run(w, script(flow(w, 'registry')));
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toContain('service worker: could not upload');
    expect(lastAom(r.out)).toContain('nothing was switched');
    expect(w.calls('server').some((c) => / pull /.test(c) || c.startsWith('docker pull'))).toBe(false);
    nothingSwitched(w);
  });

  it('a pull that fails for the second service: nothing is switched, the message names the service', () => {
    const w = world();
    writeFileSync(join(w.server, 'fail-pull-demo-worker'), '1');
    const r = run(w, script(flow(w, 'registry')));
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toContain('service worker: the server could not download');
    expect(lastAom(r.out)).toContain('nothing was switched');
    nothingSwitched(w);
  });

  it('a service that stays exited after the switch: both go back to their images, the override is removed', () => {
    const w = world();
    writeFileSync(join(w.server, 'exited-worker'), `demo-worker:${SHORT}`);
    const r = run(w, script(flow(w, 'registry')));
    expect(r.code, r.out).not.toBe(0);
    expect(w.image('demo-server')).toBe(OLD_APP);
    expect(w.image('worker')).toBe(OLD_WORKER);
    expect(existsSync(override(w))).toBe(false);
    expect(lastAom(r.out)).toContain('worker');
    expect(r.out).toContain('rolled back demo-server worker');
    untouched(w);
  });

  it('going back to an earlier release restores both registry images without building or pulling again', () => {
    const w = world();
    expect(run(w, script(flow(w, 'registry'))).code).toBe(0);
    expect(run(w, script(flow(w, 'registry')), { AOM_DEPLOY_COMMIT: COMMIT2 }).code).toBe(0);
    expect(w.image('worker')).toBe(`${REG}/demo-worker:${SHORT2}`);
    const builds = w.calls('local').filter((c) => / build /.test(c)).length;
    const pulls = w.calls('server').filter((c) => /\bpull\b/.test(c)).length;
    const r = run(w, script(flow(w, 'registry')));
    expect(r.code, r.out).toBe(0);
    expect(w.image('demo-server')).toBe(`${REG}/demo-server:${SHORT}`);
    expect(w.image('worker')).toBe(`${REG}/demo-worker:${SHORT}`);
    expect(w.calls('local').filter((c) => / build /.test(c))).toHaveLength(builds);
    expect(w.calls('server').filter((c) => /\bpull\b/.test(c))).toHaveLength(pulls);
    expect(readFileSync(override(w), 'utf8')).toContain(`${REG}/demo-worker:${SHORT}`);
  });

  it('CI publishes the images: nothing is built or pushed here, both are pulled and switched', () => {
    const w = world();
    writeFileSync(regFile(w), `${REG}/demo-server:${SHORT}\n${REG}/demo-worker:${SHORT}\n`);
    const r = run(w, script(flow(w, 'registry', { registryPush: false })));
    expect(r.code, r.out).toBe(0);
    expect(w.calls('local').some((c) => / build | push /.test(` ${c} `))).toBe(false);
    expect(w.image('demo-server')).toBe(`${REG}/demo-server:${SHORT}`);
    expect(w.image('worker')).toBe(`${REG}/demo-worker:${SHORT}`);
  });

  it('CI published only the app image: nothing is switched and the message names the other service', () => {
    const w = world();
    writeFileSync(regFile(w), `${REG}/demo-server:${SHORT}\n`);
    const r = run(w, script(flow(w, 'registry', { registryPush: false })));
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toContain('service worker');
    nothingSwitched(w);
  });

  it('a dry run pushes nothing, pulls nothing and changes nothing', () => {
    const w = world();
    const r = run(w, script(flow(w, 'registry')), { AOM_DEPLOY_DRY_RUN: '1' });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`would: upload ${REG}/demo-worker:${SHORT} (worker)`);
    expect(w.calls('local').some((c) => / push /.test(` ${c} `))).toBe(false);
    expect(w.calls('server').some((c) => /\bpull\b/.test(c))).toBe(false);
    nothingSwitched(w);
  });
});

/**
 * A stack that pins images in the server's .env: the app and the worker each have their own line, cron is named in
 * docker-compose.guildwise.yml. Only the two lines change; every other line, comment, `export ` prefix and CR stays as it was,
 * and a failure puts the lines (and the override file) back exactly.
 */
describe('several rebuilt services on a server: .env image lines per service', () => {
  const OLD_CRON = 'demo-cron:old-cron-000000';
  const SECRET = 'hunter2-not-for-logs-5c1e';
  const ENV_BEFORE = [
    '# the settings of the stack',
    `DEMO_IMAGE=${OLD_APP}`,
    `SECRET="${SECRET}"`,
    '',
    `export WORKER_IMAGE=${OLD_WORKER}\r`,
    'DEMO_IMAGE_TAG=keep-me',
    '',
  ].join('\n');
  const envFile = (w: W) => join(w.appDir, '.env');
  const readEnv = (w: W) => readFileSync(envFile(w), 'utf8');
  const snapshot = (w: W, short = SHORT) => join(w.appDir, `.guildwise-switch-before-${short}`);

  /** The world of the other cases, with the images pinned in .env and a third part (cron) that has no line. */
  const envWorld = (opts: { cron?: boolean; override?: string } = {}): W => {
    const w = world();
    const cron = opts.cron ?? true;
    const files = join(w.appDir, 'compose.yaml');
    writeFileSync(
      files,
      `services:\n  demo-server:\n    image: \${DEMO_IMAGE}\n    ports:\n      - "5500:500"\n  worker:\n    image: \${WORKER_IMAGE:-demo-worker:fallback}\n${
        cron ? `  cron:\n    image: ${OLD_CRON}\n` : ''
      }  postgres:\n    image: postgres:18\n`,
    );
    writeFileSync(envFile(w), ENV_BEFORE);
    const started = opts.override ? `${files},${override(w)}` : files;
    if (opts.override) writeFileSync(override(w), opts.override);
    const seed = (svc: string, id: string, image: string, port = '') =>
      writeFileSync(join(w.server, 'c', svc), `${id}\n${image}\ndemo-flow5-remote\n${started}\n${port}\n`);
    seed('demo-server', 'app-old-cid', OLD_APP, '5500');
    seed('worker', 'worker-old-cid', OLD_WORKER);
    if (cron) {
      seed('cron', 'cron-old-cid', OLD_CRON);
      writeFileSync(join(w.server, 'images', OLD_CRON.replace(/[/:@]/g, '_')), OLD_CRON);
    }
    // a server `mv` that fails once when it writes the override file (switch: fail-mv-override in the server's state folder)
    const bin = join(w.root, 'bin');
    writeFileSync(
      join(bin, 'mv'),
      `#!/bin/bash\nlast="\${*: -1}"\nif [ "\${FAKE_SIDE:-}" = remote ] && [ -f "$FAKE_STATE_REMOTE/fail-mv-override" ] && [ "\${last##*/}" = docker-compose.guildwise.yml ]; then rm -f "$FAKE_STATE_REMOTE/fail-mv-override"; echo "mv: cannot move to $last: Read-only file system" >&2; exit 1; fi\nPATH=/usr/bin:/bin exec mv "$@"\n`,
    );
    chmodSync(join(bin, 'mv'), 0o755);
    return w;
  };

  const envFlow = (
    w: W,
    method: 'ship' | 'build_on_server' | 'registry' = 'ship',
    opts: { cron?: boolean; rollback?: boolean } = {},
  ) => {
    const env = sshShipEnv({
      ...(method === 'registry' ? { registry: REG } : {}),
      name: 'live',
      label: 'Live site',
      target: 'flow5-server',
      host: 'e2e-flow',
      composeFile: join(w.appDir, 'compose.yaml'),
      composeProject: 'demo-flow5-remote',
      service: 'demo-server',
      imageName: 'demo-server',
      imageVar: 'DEMO_IMAGE',
      healthUrl: 'http://127.0.0.1:5500/ready',
      method,
      database: { service: 'postgres', dir: join(w.appDir, 'backups') },
    });
    return {
      ...env,
      ...(opts.rollback === false ? { rollback: false } : {}),
      app: {
        ...env.app,
        alsoRebuild: [
          { service: 'worker', imageName: 'demo-worker', imageVar: 'WORKER_IMAGE' },
          ...((opts.cron ?? true) ? [{ service: 'cron', imageName: 'demo-cron' }] : []),
        ],
      },
    };
  };

  const prefix = (method: string) => (method === 'registry' ? `${REG}/` : '');
  const envAfter = (p: string, short: string) =>
    ENV_BEFORE.replace(`DEMO_IMAGE=${OLD_APP}`, `DEMO_IMAGE=${p}demo-server:${short}`).replace(
      `export WORKER_IMAGE=${OLD_WORKER}\r`,
      `export WORKER_IMAGE=${p}demo-worker:${short}\r`,
    );
  const noSecret = (w: W, out: string) => {
    expect(out).not.toContain(SECRET);
    expect(w.calls('server').join('\n')).not.toContain(SECRET);
    expect(w.calls('local').join('\n')).not.toContain(SECRET);
    const sshLog = join(w.root, 'calls.log');
    if (existsSync(sshLog)) expect(readFileSync(sshLog, 'utf8')).not.toContain(SECRET);
  };
  const oldImages = (w: W) => {
    expect(w.image('demo-server')).toBe(OLD_APP);
    expect(w.image('worker')).toBe(OLD_WORKER);
    expect(w.image('cron')).toBe(OLD_CRON);
  };

  for (const method of ['ship', 'build_on_server', 'registry'] as const) {
    it(`${method}: the two lines hold the new images, cron is named in the override, every other line is unchanged`, () => {
      const w = envWorld();
      const r = run(w, script(envFlow(w, method)));
      expect(r.code, r.out).toBe(0);
      const p = prefix(method);
      expect(readEnv(w)).toBe(envAfter(p, SHORT));
      const ov = readFileSync(override(w), 'utf8');
      expect(ov).toContain(`  cron:\n    image: "${p}demo-cron:${SHORT}"`);
      expect(ov).not.toContain('demo-server:');
      expect(ov).not.toContain('worker:');
      expect(w.image('demo-server')).toBe(`${p}demo-server:${SHORT}`);
      expect(w.image('worker')).toBe(`${p}demo-worker:${SHORT}`);
      expect(w.image('cron')).toBe(`${p}demo-cron:${SHORT}`);
      expect(r.out).toContain(`released: worker runs ${p}demo-worker:${SHORT}`);
      expect(r.out).toContain(`settings point at (worker): ${OLD_WORKER}`);
      // the snapshot holds only the named lines, exactly, and no override (there was none)
      expect(readFileSync(join(snapshot(w), 'env-lines'), 'utf8')).toBe(
        `DEMO_IMAGE\tDEMO_IMAGE=${OLD_APP}\nWORKER_IMAGE\texport WORKER_IMAGE=${OLD_WORKER}\r\n`,
      );
      expect(existsSync(join(snapshot(w), 'override'))).toBe(false);
      noSecret(w, r.out);
      untouched(w);
      expect(w.calls('server').some((c) => /\b(down|rm|stop|kill)\b/.test(c))).toBe(false);
    });

    it(`${method}: a service that stays exited after the restart: .env byte-identical, no override, every part back on its old image`, () => {
      const w = envWorld();
      writeFileSync(join(w.server, 'exited-worker'), `demo-worker:${SHORT}`);
      const r = run(w, script(envFlow(w, method)));
      expect(r.code, r.out).not.toBe(0);
      expect(readEnv(w)).toBe(ENV_BEFORE);
      expect(existsSync(override(w))).toBe(false);
      oldImages(w);
      expect(lastAom(r.out)).toContain('worker');
      expect(r.out).toContain('rolled back demo-server worker cron');
      noSecret(w, r.out);
      untouched(w);
    });
  }

  it('the switch fails half-way (the override cannot be written): .env unchanged, nothing restarted', () => {
    const w = envWorld();
    writeFileSync(join(w.server, 'fail-mv-override'), '1');
    const r = run(w, script(envFlow(w)));
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toContain('could not switch the settings lines');
    expect(r.out).toContain('nothing was restarted');
    expect(readEnv(w)).toBe(ENV_BEFORE);
    expect(existsSync(override(w))).toBe(false);
    expect(w.cid('demo-server')).toBe('app-old-cid');
    expect(w.cid('worker')).toBe('worker-old-cid');
    expect(w.cid('cron')).toBe('cron-old-cid');
    expect(w.calls('server').some((c) => / up /.test(c))).toBe(false);
    noSecret(w, r.out);
  });

  it('a failure before the restart with automatic rollback switched off still puts the files back', () => {
    const w = envWorld();
    writeFileSync(join(w.server, 'fail-mv-override'), '1');
    const r = run(w, script(envFlow(w, 'ship', { rollback: false })));
    expect(r.code, r.out).not.toBe(0);
    expect(readEnv(w)).toBe(ENV_BEFORE);
    expect(existsSync(override(w))).toBe(false);
    expect(w.cid('worker')).toBe('worker-old-cid');
  });

  it('going back to an earlier release puts the lines back to that release; the other lines stay as they were', () => {
    const w = envWorld();
    expect(run(w, script(envFlow(w))).code).toBe(0);
    expect(run(w, script(envFlow(w)), { AOM_DEPLOY_COMMIT: COMMIT2 }).code).toBe(0);
    expect(readEnv(w)).toBe(envAfter('', SHORT2));
    const r = run(w, script(envFlow(w)));
    expect(r.code, r.out).toBe(0);
    expect(readEnv(w)).toBe(envAfter('', SHORT));
    expect(w.image('demo-server')).toBe(`demo-server:${SHORT}`);
    expect(w.image('worker')).toBe(`demo-worker:${SHORT}`);
    expect(w.image('cron')).toBe(`demo-cron:${SHORT}`);
  });

  it('already running every new image with the lines pointing at them: nothing is done', () => {
    const w = envWorld();
    expect(run(w, script(envFlow(w))).code).toBe(0);
    const r = run(w, script(envFlow(w)));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('already deployed');
  });

  it('a stale line is not skipped: the containers run the new images but a line points elsewhere', () => {
    const w = envWorld();
    expect(run(w, script(envFlow(w))).code).toBe(0);
    writeFileSync(
      envFile(w),
      readEnv(w).replace(`WORKER_IMAGE=demo-worker:${SHORT}`, `WORKER_IMAGE=${OLD_WORKER}`),
    );
    const r = run(w, script(envFlow(w)));
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('already deployed');
    expect(readEnv(w)).toBe(envAfter('', SHORT));
  });

  it('a dry run changes no line and no file', () => {
    const w = envWorld();
    const r = run(w, script(envFlow(w)), { AOM_DEPLOY_DRY_RUN: '1' });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`would: set DEMO_IMAGE=demo-server:${SHORT}`);
    expect(readEnv(w)).toBe(ENV_BEFORE);
    expect(existsSync(override(w))).toBe(false);
    expect(existsSync(snapshot(w))).toBe(false);
    expect(w.cid('worker')).toBe('worker-old-cid');
  });

  describe('coming from an override that names every part (several parts before per-part lines)', () => {
    const EARLIER = `# Written by Guildwise. It names the version that runs; your own compose file is not changed.\nservices:\n  demo-server:\n    image: "${OLD_APP}"\n  worker:\n    image: "${OLD_WORKER}"\n`;

    it('both parts get a line: the override is removed and both run the new images from .env', () => {
      const w = envWorld({ cron: false, override: EARLIER });
      const r = run(w, script(envFlow(w, 'ship', { cron: false })));
      expect(r.code, r.out).toBe(0);
      expect(existsSync(override(w))).toBe(false);
      expect(readEnv(w)).toBe(envAfter('', SHORT));
      expect(w.image('demo-server')).toBe(`demo-server:${SHORT}`);
      expect(w.image('worker')).toBe(`demo-worker:${SHORT}`);
      expect(readFileSync(join(snapshot(w), 'override'), 'utf8')).toBe(EARLIER);
    });

    it('a failure in that update puts the earlier override back exactly, with the lines and the old images', () => {
      const w = envWorld({ cron: false, override: EARLIER });
      writeFileSync(join(w.server, 'exited-worker'), `demo-worker:${SHORT}`);
      const r = run(w, script(envFlow(w, 'ship', { cron: false })));
      expect(r.code, r.out).not.toBe(0);
      expect(readFileSync(override(w), 'utf8')).toBe(EARLIER);
      expect(readEnv(w)).toBe(ENV_BEFORE);
      expect(w.image('demo-server')).toBe(OLD_APP);
      expect(w.image('worker')).toBe(OLD_WORKER);
      expect(lastAom(r.out)).toContain('worker');
    });
  });
});

describe('several rebuilt services on a server: build on the server with secret build arguments', () => {
  const MARK_APP = 'MARKER_9f3c_app';
  const MARK_WORKER = 'MARKER_9f3c_worker';
  const withSecrets = (w: W) => {
    const e = flow(w, 'build_on_server');
    return {
      ...e,
      app: {
        ...e.app,
        build: {
          args: [
            { name: 'APP_TOKEN', secret: 'S1' },
            { name: 'MODE', value: 'plain' },
          ],
        },
        alsoRebuild: [
          {
            service: 'worker',
            imageName: 'demo-worker',
            build: { target: 'w', args: [{ name: 'TOKEN', secret: 'S2' }] },
          },
        ],
      },
    };
  };
  const secrets = { S1: MARK_APP, S2: MARK_WORKER };
  const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
  const leftOver = (w: W) => readdirSync(w.root).filter((n) => n.startsWith('aom-build.'));
  const noMarker = (w: W, out: string, c: string) => {
    for (const m of [MARK_APP, MARK_WORKER]) {
      expect(out).not.toContain(m);
      expect(c).not.toContain(m);
      expect(read(join(w.root, 'calls.log'))).not.toContain(m);
      expect(w.calls('server').join('\n')).not.toContain(m);
      for (const svc of ['demo-server', 'worker'])
        expect(read(join(w.root, `build-files-${svc}`))).not.toContain(m);
    }
  };

  it('each service gets only its own values, through its own build; the values are never on a command line or in a file', () => {
    const w = world();
    const c = script(withSecrets(w));
    const r = run(w, c, secrets);
    expect(r.code, r.out).toBe(0);
    expect(w.image('demo-server')).toBe(`demo-server:${SHORT}`);
    expect(w.image('worker')).toBe(`demo-worker:${SHORT}`);
    expect(read(join(w.root, 'build-env-demo-server'))).toBe(`AOM_BA_1_1=${MARK_APP}\nAOM_BA_1_2=plain\n`);
    expect(read(join(w.root, 'build-env-worker'))).toBe(`AOM_BA_2_1=${MARK_WORKER}\n`);
    expect(read(join(w.root, 'build-files-worker'))).toContain('TOKEN: "${AOM_BA_2_1}"');
    expect(read(join(w.root, 'build-files-worker'))).toContain('target: "w"');
    noMarker(w, r.out, c);
    expect(leftOver(w)).toEqual([]);
  });

  it('a build that fails on the server: nothing switched, no private folder left, no value shown', () => {
    const w = world();
    writeFileSync(join(w.server, 'fail-build-worker'), '1');
    const c = script(withSecrets(w));
    const r = run(w, c, secrets);
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toContain('service worker: the server could not build it');
    expect(existsSync(record(w))).toBe(false);
    expect(w.image('worker')).toBe(OLD_WORKER);
    noMarker(w, r.out, c);
    expect(leftOver(w)).toEqual([]);
  });

  it('a missing secret stops before the first step, naming the secret and not the value', () => {
    const w = world();
    const r = run(w, script(withSecrets(w)), { S1: MARK_APP });
    expect(r.code, r.out).not.toBe(0);
    expect(lastAom(r.out)).toContain(
      'needs the secret S2, which is not set on this computer; nothing was changed',
    );
    expect(r.out).not.toContain(MARK_APP);
    expect(w.calls('server').some((c) => / build /.test(c))).toBe(false);
    expect(existsSync(join(w.root, 'build-env-demo-server'))).toBe(false);
  });

  it('a dry run sends no value and changes nothing', () => {
    const w = world();
    const r = run(w, script(withSecrets(w)), { ...secrets, AOM_DEPLOY_DRY_RUN: '1' });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('TOKEN=****');
    expect(r.out).not.toContain(MARK_WORKER);
    expect(existsSync(join(w.root, 'build-env-worker'))).toBe(false);
    expect(w.image('worker')).toBe(OLD_WORKER);
  });
});
