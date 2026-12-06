import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSetup, localAdoptEnv } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The wrapper `compileSetup` generates around the project's own deploy script, run for real against a fake docker and
 * curl: the previous image of each listed service is tagged, the script runs in the checkout, and a non-zero exit or an
 * unhealthy site puts back only the services whose image changed. A dry run never runs the script.
 */

const COMMIT = '4f2c1ab9d0e84c7aa1b2c3d4e5f60718293a4b5c';
const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** The own script: records that it ran, where and with what, updates the services named in STUB_UPDATES, exits STUB_EXIT. */
const STUB = `#!/bin/bash
touch "$FAKE_ROOT/stub-ran"
pwd > "$FAKE_ROOT/stub-pwd"
echo "$*" > "$FAKE_ROOT/stub-args"
env | sed -n 's/^\\(AOM_DEPLOY_[A-Z_]*\\)=.*/\\1/p' | sort > "$FAKE_ROOT/stub-env"
[ -e /proc/self/fd/9 ] && touch "$FAKE_ROOT/stub-has-lock-fd"
for s in \${STUB_UPDATES:-}; do echo "sha256:new\${s//-/}" > "$FAKE_ROOT/state-own/running-$s"; done
exit "\${STUB_EXIT:-0}"
`;
const STUB_SHA = createHash('sha256').update(STUB).digest('hex');

function wrapper(own: Record<string, unknown> = {}): string {
  const env = localAdoptEnv({
    name: 'uat',
    label: 'Test copy',
    target: 'aom-uat',
    composeFile: '~/uat/docker-compose.yml',
    composeProject: 'aom-uat',
    service: 'app',
    imageName: 'aom-uat-app',
    appUrl: 'http://localhost:4700',
  }) as unknown as Record<string, unknown> & { steps: Array<{ kind: string }> };
  env.steps = env.steps.filter((s) => s.kind === 'db_backup');
  env.ownScript = {
    path: 'deploy/gwp/deploy-uat.sh',
    sha256: STUB_SHA,
    args: ['--env', 'uat'],
    services: ['video-worker'],
    ...own,
  };
  const c = compileSetup({ environments: [env] });
  if (!c.ok) throw new Error(c.issues.join('; '));
  return (c.files.find((f) => f.path === 'scripts/uat.sh') as { content: string }).content;
}

function world() {
  const root = tmp('aom-own-');
  const home = join(root, 'home');
  const checkout = join(root, 'checkout');
  const bin = join(root, 'bin');
  const state = join(root, 'state-own');
  for (const d of [home, checkout, bin, state, join(home, 'uat')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, 'uat', 'docker-compose.yml'), 'services: {}\n');
  const put = (name: string, body: string) => {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  };
  put('docker', readFileSync(join(FIX, 'fake-docker-own.sh'), 'utf8'));
  put(
    'curl',
    `#!/bin/bash\necho "curl $*" >> "$FAKE_ROOT/calls.log"\nif [ -f "$FAKE_ROOT/unhealthy" ]; then printf 500; else printf 200; fi\n`,
  );
  // both services run an older build
  writeFileSync(join(state, 'running-app'), 'sha256:0ld0a9\n');
  writeFileSync(join(state, 'running-video-worker'), 'sha256:0ld0b9\n');
  const own = join(root, 'run', 'own-script', 'deploy-uat.sh');
  mkdirSync(dirname(own), { recursive: true });
  writeFileSync(own, STUB, { mode: 0o700 });
  const read = (f: string) =>
    existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8').split('\n').filter(Boolean) : [];
  const running = (s: string) => readFileSync(join(state, `running-${s}`), 'utf8').trim();
  return { root, home, checkout, bin, own, read, running };
}

type W = ReturnType<typeof world>;

function run(w: W, content: string, over: Record<string, string | undefined> = {}) {
  const file = join(w.root, 'deploy.sh');
  writeFileSync(file, content, { mode: 0o755 });
  const env: Record<string, string> = {
    PATH: `${w.bin}:/usr/bin:/bin`,
    HOME: w.home,
    TMPDIR: w.root,
    XDG_RUNTIME_DIR: w.root,
    FAKE_ROOT: w.root,
    BASH_ENV: join(FIX, 'fake-sleep.sh'),
    AOM_DEPLOY_COMMIT: COMMIT,
    AOM_DEPLOY_CHECKOUT: w.checkout,
    AOM_DEPLOY_ENV: 'uat',
    AOM_DEPLOY_APP_URL: 'http://localhost:4700',
    AOM_DEPLOY_DRY_RUN: '0',
    AOM_DEPLOY_OWN_SCRIPT: w.own,
  };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const r = spawnSync('bash', [file], { env, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('the own-script wrapper, against a fake docker', () => {
  it('a real run: tags the previous images, runs the verified copy in the checkout with its arguments, without the lock fd', () => {
    const w = world();
    const r = run(w, wrapper(), { STUB_UPDATES: 'app video-worker' });
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(w.root, 'stub-ran'))).toBe(true);
    expect(readFileSync(join(w.root, 'stub-pwd'), 'utf8').trim()).toBe(w.checkout);
    expect(readFileSync(join(w.root, 'stub-args'), 'utf8').trim()).toBe('--env uat');
    expect(existsSync(join(w.root, 'stub-has-lock-fd'))).toBe(false);
    const names = w.read('stub-env');
    for (const n of ['AOM_DEPLOY_COMMIT', 'AOM_DEPLOY_CHECKOUT', 'AOM_DEPLOY_ENV', 'AOM_DEPLOY_OWN_SCRIPT'])
      expect(names).toContain(n);
    // the previous image of every listed service is kept under a rollback name
    expect(w.read('tags.log')).toEqual([
      'sha256:0ld0a9 guildwise-rollback/aom-uat-app:app-uat',
      'sha256:0ld0b9 guildwise-rollback/aom-uat-app:video-worker-uat',
    ]);
    // nothing was put back, the new images stay
    expect(existsSync(join(w.root, 'up.log'))).toBe(false);
    expect(w.running('app')).toBe('sha256:newapp');
    expect(r.out).toMatch(/AOM-DEPLOY \{"commit":"4f2c1ab9d0e84c7aa1b2c3d4e5f60718293a4b5c"/);
    expect(w.read('forbidden.log')).toEqual([]);
  });

  it('the script exits non-zero: only the services whose image changed are put back', () => {
    const w = world();
    const r = run(w, wrapper(), { STUB_UPDATES: 'app', STUB_EXIT: '3' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('exited with 3');
    expect(r.out).toContain('putting the previous versions back: app');
    const ups = w.read('up.log');
    expect(ups).toHaveLength(1);
    expect(ups[0]).toContain('up -d --no-build --no-deps app');
    expect(ups[0]).not.toContain('video-worker');
    expect(readFileSync(join(w.root, 'rollback.yml'), 'utf8')).toBe(
      'services:\n  app:\n    image: "guildwise-rollback/aom-uat-app:app-uat"\n',
    );
    expect(w.running('app')).toBe('guildwise-rollback/aom-uat-app:app-uat');
    expect(w.running('video-worker')).toBe('sha256:0ld0b9');
    expect(w.read('forbidden.log')).toEqual([]);
  });

  it('the site is not healthy after the script: every changed service is put back', () => {
    const w = world();
    writeFileSync(join(w.root, 'unhealthy'), '');
    const r = run(w, wrapper(), { STUB_UPDATES: 'app video-worker' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('did not become healthy');
    expect(r.out).toContain('putting the previous versions back: app video-worker');
    expect(w.read('up.log')[0]).toContain('up -d --no-build --no-deps app video-worker');
    expect(w.running('video-worker')).toBe('guildwise-rollback/aom-uat-app:video-worker-uat');
  });

  it('a script that failed without changing any image: nothing is put back', () => {
    const w = world();
    const r = run(w, wrapper(), { STUB_EXIT: '2' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('nothing to put back');
    expect(existsSync(join(w.root, 'up.log'))).toBe(false);
  });

  it('a service that was not running has no previous version to go back to', () => {
    const w = world();
    spawnSync('rm', [join(w.root, 'state-own', 'running-video-worker')]);
    const r = run(w, wrapper(), { STUB_UPDATES: 'app video-worker', STUB_EXIT: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('there is no previous version of video-worker');
    expect(w.read('up.log')[0]).toMatch(/--no-deps app$/);
  });

  it('a dry run checks and says what it would do, and never runs the script', () => {
    const w = world();
    const r = run(w, wrapper(), { AOM_DEPLOY_DRY_RUN: '1', STUB_UPDATES: 'app' });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`run your own script deploy/gwp/deploy-uat.sh (sha256 ${STUB_SHA.slice(0, 12)})`);
    expect(r.out).toContain('your script was not run');
    expect(existsSync(join(w.root, 'stub-ran'))).toBe(false);
    expect(existsSync(join(w.root, 'tags.log'))).toBe(false);
    expect(existsSync(join(w.root, 'up.log'))).toBe(false);
  });

  it('refuses without the verified copy from the runner (an older runner), before anything runs', () => {
    const w = world();
    const r = run(w, wrapper(), { AOM_DEPLOY_OWN_SCRIPT: undefined });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('needs an update');
    expect(existsSync(join(w.root, 'stub-ran'))).toBe(false);
    expect(existsSync(join(w.root, 'calls.log'))).toBe(false);
  });

  it('refuses a copy whose hash is not the approved one, before anything runs', () => {
    const w = world();
    writeFileSync(w.own, `${STUB}# changed\n`);
    const r = run(w, wrapper());
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('script changed since approval, approve again (deploy/gwp/deploy-uat.sh)');
    expect(existsSync(join(w.root, 'stub-ran'))).toBe(false);
    expect(existsSync(join(w.root, 'calls.log'))).toBe(false);
  });

  it('with no arguments the script gets none (empty array under set -u)', () => {
    const w = world();
    const r = run(w, wrapper({ args: [], services: [] }));
    expect(r.code, r.out).toBe(0);
    expect(readFileSync(join(w.root, 'stub-args'), 'utf8').trim()).toBe('');
    expect(w.read('tags.log')).toEqual(['sha256:0ld0a9 guildwise-rollback/aom-uat-app:app-uat']);
  });
});
