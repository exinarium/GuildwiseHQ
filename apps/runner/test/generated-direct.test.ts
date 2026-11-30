import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSetup, type DirectManager, directEnv } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { cleanupTmp, gitCommit, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The scripts for an app that runs DIRECTLY on the machine (no Docker), run for real against a fake `systemctl`, `pm2`, `sudo`,
 * `curl` and `ssh` on PATH: a dry run changes nothing, a real run keeps one folder per version and only the app is restarted
 * (through sudo only when confirmed), a failed build or backup stops before anything is switched, an unhealthy site is rolled
 * back to the previous folder, a plain folder is only adopted when the person said so, and old folders are pruned safely.
 */

/** The checkout is a real git repository with one fixed commit (same files, author and dates: the id is always the same). */
const COMMIT = 'ccc882384f960d462ce4b64798c78dd2b53f6025';
const SHORT = COMMIT.slice(0, 12);
const OLD = 'a'.repeat(12);
const here = dirname(fileURLToPath(import.meta.url));
// the setup script copies a sqlite database with sqlite3 .backup; the tests that build one need the tool where the
// script looks for it: its own PATH (`/usr/bin:/bin` after the fake tools), not the PATH of this test process
const SQLITE_SKIP = "sqlite3 not in /usr/bin or /bin (the script's PATH)";
const hasSqlite =
  spawnSync('sqlite3', ['--version'], { env: { ...process.env, PATH: '/usr/bin:/bin' } }).status === 0;

interface World {
  root: string;
  home: string;
  app: string;
  checkout: string;
  env: NodeJS.ProcessEnv;
  calls: () => string[];
}

function world(): World {
  const root = tmp('aom-direct-');
  const home = join(root, 'home');
  const app = join(home, 'app');
  const checkout = join(root, 'checkout');
  const bin = join(root, 'bin');
  for (const d of [home, app, checkout, bin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(checkout, 'server.js'), 'console.log("hi")\n');
  writeFileSync(join(checkout, 'package.json'), '{}\n');
  gitCommit(checkout);
  const put = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  put(
    'systemctl',
    `echo "systemctl $*" >> "$FAKE_ROOT/calls.log"
args=("$@"); [ "\${args[0]:-}" = "--user" ] && args=("\${args[@]:1}")
case "\${args[0]:-}" in
  show-environment) [ -f "$FAKE_ROOT/no-user-session" ] && exit 1; echo "XDG_RUNTIME_DIR=/run/user/1000" ;;
  show) [ -f "$FAKE_ROOT/unknown-unit" ] && echo not-found || echo loaded ;;
  restart) [ -f "$FAKE_ROOT/restart-fails" ] && exit 1; if [ -f "$FAKE_ROOT/restart-fails-once" ]; then rm -f "$FAKE_ROOT/restart-fails-once"; exit 1; fi; echo "\${args[1]}" >> "$FAKE_ROOT/restarts.log" ;;
  *) echo "fake systemctl: unexpected $*" >&2; exit 2 ;;
esac`,
  );
  put(
    'pm2',
    `echo "pm2 $*" >> "$FAKE_ROOT/calls.log"
case "$1" in describe) exit 0 ;; restart) echo "$2" >> "$FAKE_ROOT/restarts.log" ;; *) echo "fake pm2: unexpected $*" >&2; exit 2 ;; esac`,
  );
  put(
    'sudo',
    `echo "sudo $*" >> "$FAKE_ROOT/calls.log"
if [ "$1" = -n ]; then shift; else echo "sudo asked for a password" >> "$FAKE_ROOT/forbidden.log"; exit 1; fi
if [ -f "$FAKE_ROOT/sudo-asks" ]; then echo "sudo: a password is required" >&2; exit 1; fi
if [ "$1" = -l ]; then [ -f "$FAKE_ROOT/sudo-denies-command" ] && { echo "Sorry, user may not run sudo" >&2; exit 1; }; exit 0; fi
exec "$@"`,
  );
  put(
    'curl',
    `echo "curl $*" >> "$FAKE_ROOT/calls.log"
n=0; [ -f "$FAKE_ROOT/restarts.log" ] && n=$(wc -l < "$FAKE_ROOT/restarts.log")
if [ -f "$FAKE_ROOT/unhealthy" ] && [ "$n" -lt "$(cat "$FAKE_ROOT/unhealthy")" ]; then printf 500; else printf 200; fi`,
  );
  put(
    'pg_dump',
    `[ -f "$FAKE_ROOT/dump-fails" ] && exit 1
for i in $(seq 1 40); do echo "-- fake dump line $i of the database $1 padding padding"; done`,
  );
  // `ln` that can be told to fail when it makes the link of a folder that is being adopted
  put(
    'ln',
    `case "$*" in *releases/initial*) [ -f "$FAKE_ROOT/ln-fails" ] && { echo "ln: failed" >&2; exit 1; } ;; esac
exec /usr/bin/ln "$@"`,
  );
  writeFileSync(join(bin, 'ssh'), readFileSync(join(here, 'fixtures', 'fake-ssh.sh'), 'utf8'));
  chmodSync(join(bin, 'ssh'), 0o755);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    TMPDIR: root,
    XDG_RUNTIME_DIR: root,
    FAKE_ROOT: root,
    BASH_ENV: join(here, 'fixtures', 'fake-sleep.sh'),
    AOM_DEPLOY_COMMIT: COMMIT,
    AOM_DEPLOY_CHECKOUT: checkout,
    AOM_DEPLOY_APP_URL: 'http://localhost:3000',
    AOM_DEPLOY_DRY_RUN: '0',
    AOM_DEPLOY_HOST: 'shop-box',
  };
  const read = (f: string) =>
    existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8').split('\n').filter(Boolean) : [];
  return { root, home, app, checkout, env, calls: () => read('calls.log') };
}

const restarts = (w: World) =>
  existsSync(join(w.root, 'restarts.log'))
    ? readFileSync(join(w.root, 'restarts.log'), 'utf8').split('\n').filter(Boolean)
    : [];
const forbidden = (w: World) =>
  existsSync(join(w.root, 'forbidden.log')) ? readFileSync(join(w.root, 'forbidden.log'), 'utf8') : '';

const systemd = (over: Partial<Extract<DirectManager, { kind: 'systemd' }>> = {}): DirectManager => ({
  kind: 'systemd',
  unit: 'shop.service',
  scope: 'system',
  sudo: false,
  ...over,
});

function script(w: World, over: Record<string, unknown> = {}, host = false): string {
  const env = directEnv({
    name: 'live',
    label: 'Live site',
    target: 'shop',
    appDir: w.app,
    ...(host ? { host: 'shop-box' } : {}),
    manager: systemd({ sudo: true }),
    build: [{ label: 'Install', argv: ['sh', '-c', 'echo built > built.txt'] }],
    shared: ['.env'],
    database: { engine: 'postgres', database: 'shop', dir: join(w.app, 'backups') },
    healthUrl: 'http://127.0.0.1:3000/health',
    ...over,
  } as never);
  const c = compileSetup({ environments: [env] });
  if (!c.ok) throw new Error(c.issues.join('; '));
  return (c.files.find((f) => f.path === 'scripts/live.sh') as { content: string }).content;
}

function run(w: World, content: string, over: Record<string, string> = {}) {
  const file = join(w.root, 'deploy.sh');
  writeFileSync(file, content, { mode: 0o755 });
  const r = spawnSync('bash', [file], { env: { ...w.env, ...over }, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** An earlier release is running: `releases/<OLD>` with a marker file, `current` pointing at it, a shared settings file. */
function running(w: World): string {
  const rel = join(w.app, 'releases', OLD);
  mkdirSync(rel, { recursive: true });
  writeFileSync(join(rel, 'marker.txt'), 'old version');
  mkdirSync(join(w.app, 'shared'), { recursive: true });
  writeFileSync(join(w.app, 'shared', '.env'), 'SECRET=keep-me\n');
  symlinkSync(rel, join(w.app, 'current'));
  return rel;
}

describe('an app that runs directly: this computer, systemd with confirmed sudo', () => {
  it('a dry run checks and says what it would do, and changes nothing', () => {
    const w = world();
    running(w);
    const r = run(w, script(w), { AOM_DEPLOY_DRY_RUN: '1' });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('dry run: only checking');
    expect(r.out).toContain('would: back up the postgres database');
    expect(r.out).toContain(`would: point ${join(w.app, 'current')} at ${join(w.app, 'releases', SHORT)}`);
    expect(r.out).toContain('dry run finished: nothing was changed');
    expect(readdirSync(join(w.app, 'releases'))).toEqual([OLD]);
    expect(readlinkSync(join(w.app, 'current'))).toBe(join(w.app, 'releases', OLD));
    expect(restarts(w)).toEqual([]);
    expect(existsSync(join(w.app, 'backups'))).toBe(false);
  });

  it('a real run: new folder, shared file linked, build, link switched, only the app restarted with sudo -n, backup kept', () => {
    const w = world();
    running(w);
    const r = run(w, script(w));
    expect(r.code, r.out).toBe(0);
    const rel = join(w.app, 'releases', SHORT);
    expect(readFileSync(join(rel, 'server.js'), 'utf8')).toContain('hi');
    expect(readFileSync(join(rel, 'built.txt'), 'utf8')).toBe('built\n');
    expect(lstatSync(join(rel, '.env')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(rel, '.env'), 'utf8')).toBe('SECRET=keep-me\n');
    expect(readlinkSync(join(w.app, 'current'))).toBe(rel);
    // the earlier version is still there, untouched
    expect(readFileSync(join(w.app, 'releases', OLD, 'marker.txt'), 'utf8')).toBe('old version');
    expect(restarts(w)).toEqual(['shop.service']);
    expect(w.calls().filter((c) => c.startsWith('sudo'))).toEqual(['sudo -n systemctl restart shop.service']);
    expect(readdirSync(join(w.app, 'backups'))).toHaveLength(1);
    expect(r.out).toContain('AOM-DEPLOY {"commit"');
    expect(forbidden(w)).toBe('');
    // never any other service, never stop/disable
    expect(w.calls().filter((c) => /systemctl (stop|disable|mask|kill|daemon)/.test(c))).toEqual([]);
  });

  it('the first deploy into an empty app folder works (nothing to go back to)', () => {
    const w = world();
    const r = run(w, script(w, { shared: [], database: undefined }));
    expect(r.code, r.out).toBe(0);
    expect(readlinkSync(join(w.app, 'current'))).toBe(join(w.app, 'releases', SHORT));
  });

  it('the same version again, healthy: nothing happens', () => {
    const w = world();
    const rel = join(w.app, 'releases', SHORT);
    mkdirSync(rel, { recursive: true });
    symlinkSync(rel, join(w.app, 'current'));
    const r = run(w, script(w, { shared: [], database: undefined }));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('already deployed');
    expect(restarts(w)).toEqual([]);
  });

  it('an unhealthy site: the link goes back to the previous folder, the app is restarted again, the database is left alone', () => {
    const w = world();
    const old = running(w);
    writeFileSync(join(w.root, 'unhealthy'), '2'); // unhealthy until the second restart
    const r = run(w, script(w));
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain('putting the previous version back');
    expect(r.out).toContain(`rolled back to ${old}`);
    expect(r.out).toContain('the database was NOT rolled back');
    expect(readlinkSync(join(w.app, 'current'))).toBe(old);
    expect(restarts(w)).toEqual(['shop.service', 'shop.service']);
    // the failed version's folder is kept for a look
    expect(existsSync(join(w.app, 'releases', SHORT))).toBe(true);
  });

  it('a build that fails stops before anything is switched or restarted', () => {
    const w = world();
    const old = running(w);
    const r = run(w, script(w, { build: [{ label: 'Install', argv: ['false'] }] }));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('the build step "Install" failed; the running app was not touched');
    expect(readlinkSync(join(w.app, 'current'))).toBe(old);
    expect(restarts(w)).toEqual([]);
  });

  it('a failed database backup stops everything', () => {
    const w = world();
    const old = running(w);
    writeFileSync(join(w.root, 'dump-fails'), '1');
    const r = run(w, script(w));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('the database backup failed; nothing was changed');
    expect(readdirSync(join(w.app, 'releases'))).toEqual([OLD]);
    expect(readlinkSync(join(w.app, 'current'))).toBe(old);
    expect(restarts(w)).toEqual([]);
  });

  it('sudo that asks for a password is a plain stop in the dry run, and sudo is never used when not confirmed', () => {
    const w = world();
    running(w);
    writeFileSync(join(w.root, 'sudo-asks'), '1');
    const r = run(w, script(w), { AOM_DEPLOY_DRY_RUN: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('needs sudo, and sudo asks for a password here');
    const w2 = world();
    running(w2);
    const r2 = run(w2, script(w2, { manager: systemd({ sudo: false }) }));
    expect(r2.code, r2.out).toBe(0);
    expect(w2.calls().filter((c) => c.startsWith('sudo'))).toEqual([]);
    expect(w2.calls()).toContain('systemctl restart shop.service');
  });

  it('old release folders are pruned (newest 5 kept) but never the running one, the previous one or anything else', () => {
    const w = world();
    const old = running(w);
    for (let i = 0; i < 8; i++) {
      const name = `${i}`.repeat(12);
      mkdirSync(join(w.app, 'releases', name), { recursive: true });
      spawnSync('touch', ['-d', `${i + 1} days ago`, join(w.app, 'releases', name)]);
    }
    mkdirSync(join(w.app, 'releases', 'initial'), { recursive: true });
    mkdirSync(join(w.app, 'releases', 'not-a-release'), { recursive: true });
    const r = run(w, script(w, { shared: [], database: undefined }));
    expect(r.code, r.out).toBe(0);
    const left = readdirSync(join(w.app, 'releases'));
    expect(left).toContain(SHORT);
    expect(left).toContain(old.split('/').pop());
    expect(left).toContain('initial');
    expect(left).toContain('not-a-release');
    expect(left.filter((n) => /^[0-9a-f]{12}$/.test(n)).length).toBeLessThanOrEqual(5);
  });
});

describe('adopting a plain folder', () => {
  const plain = (w: World) => {
    const dir = join(w.home, 'shop');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'app.js'), 'running now');
    return dir;
  };

  it('without the person’s yes the folder is not touched', () => {
    const w = world();
    const dir = plain(w);
    const r = run(w, script(w, { currentLink: dir, shared: [], database: undefined }));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('is a plain folder; confirm in the setup');
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(lstatSync(dir).isSymbolicLink()).toBe(false);
    expect(restarts(w)).toEqual([]);
    // a dry run says the same
    const d = run(w, script(w, { currentLink: dir, shared: [], database: undefined }), {
      AOM_DEPLOY_DRY_RUN: '1',
    });
    expect(d.code).not.toBe(0);
  });

  it('with it, the folder is moved (not copied or deleted) to releases/initial and a link takes its place; the shared file is copied from it', () => {
    const w = world();
    const dir = plain(w);
    writeFileSync(join(dir, '.env'), 'DB=local\n');
    const r = run(w, script(w, { currentLink: dir, adoptFolder: true, database: undefined }));
    expect(r.code, r.out).toBe(0);
    expect(readFileSync(join(w.app, 'releases', 'initial', 'app.js'), 'utf8')).toBe('running now');
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dir)).toBe(join(w.app, 'releases', SHORT));
    expect(readFileSync(join(w.app, 'shared', '.env'), 'utf8')).toBe('DB=local\n');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('DB=local\n');
    expect(restarts(w)).toEqual(['shop.service']);
  });

  it('if the new version does not answer the old folder comes back as the link target', () => {
    const w = world();
    const dir = plain(w);
    writeFileSync(join(w.root, 'unhealthy'), '2');
    const r = run(w, script(w, { currentLink: dir, adoptFolder: true, shared: [], database: undefined }));
    expect(r.code).not.toBe(0);
    expect(readlinkSync(dir)).toBe(join(w.app, 'releases', 'initial'));
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toBe('running now');
  });
});

describe('other managers, and a server over ssh', () => {
  it('a user service uses systemctl --user and never sudo', () => {
    const w = world();
    running(w);
    const r = run(w, script(w, { manager: systemd({ scope: 'user' }), shared: [], database: undefined }));
    expect(r.code, r.out).toBe(0);
    expect(w.calls()).toContain('systemctl --user restart shop.service');
    expect(w.calls().filter((c) => c.startsWith('sudo'))).toEqual([]);
  });

  it('pm2 restarts only the named process', () => {
    const w = world();
    running(w);
    const r = run(
      w,
      script(w, { manager: { kind: 'pm2', name: 'shop-api' }, shared: [], database: undefined }),
    );
    expect(r.code, r.out).toBe(0);
    expect(restarts(w)).toEqual(['shop-api']);
    expect(w.calls().filter((c) => c.startsWith('pm2'))).toEqual(['pm2 restart shop-api']);
  });

  it('a command of the person’s own is run as written', () => {
    const w = world();
    running(w);
    const mine = join(w.root, 'bin', 'restart-shop');
    writeFileSync(
      mine,
      '#!/bin/bash\necho "restart-shop $*" >> "$FAKE_ROOT/calls.log"\necho mine >> "$FAKE_ROOT/restarts.log"\n',
    );
    chmodSync(mine, 0o755);
    const r = run(
      w,
      script(w, {
        manager: { kind: 'command', restart: [mine, '--quick'], sudo: false },
        shared: [],
        database: undefined,
      }),
    );
    expect(r.code, r.out).toBe(0);
    expect(w.calls()).toContain('restart-shop --quick');
  });

  it('over ssh the same steps run on the server through ssh (scripts travel as an argument, the files as a tar stream)', () => {
    const w = world();
    running(w);
    const r = run(
      w,
      script(w, { manager: systemd({ scope: 'user' }), shared: ['.env'], database: undefined }, true),
    );
    expect(r.code, r.out).toBe(0);
    expect(readlinkSync(join(w.app, 'current'))).toBe(join(w.app, 'releases', SHORT));
    expect(readFileSync(join(w.app, 'releases', SHORT, 'server.js'), 'utf8')).toContain('hi');
    expect(w.calls().filter((c) => c.startsWith('ssh ')).length).toBeGreaterThan(5);
    expect(restarts(w)).toEqual(['shop.service']);
  });
});

describe('review fixes: the lock, shared data, adopting a folder, restarts', () => {
  const plainWith = (w: World, root = w.home) => {
    const dir = join(root, 'shop');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'app.js'), 'running now');
    return dir;
  };

  it('B1: a restart that leaves a process running in the background does not keep the deploy lock', () => {
    const w = world();
    running(w);
    const mine = join(w.root, 'bin', 'restart-bg');
    writeFileSync(
      mine,
      '#!/bin/bash\n/bin/sleep 25 >/dev/null 2>&1 &\necho $! > "$FAKE_ROOT/bg.pid"\necho mine >> "$FAKE_ROOT/restarts.log"\n',
    );
    chmodSync(mine, 0o755);
    try {
      const r = run(
        w,
        script(w, {
          manager: { kind: 'command', restart: [mine], sudo: false },
          shared: [],
          database: undefined,
        }),
      );
      expect(r.code, r.out).toBe(0);
      const pid = Number(readFileSync(join(w.root, 'bg.pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).not.toThrow(); // it is still running
      const lock = readdirSync(w.root).find((f) => f.endsWith('.lock'));
      expect(lock).toBeTruthy();
      // the next deploy can take the lock
      const f = spawnSync('flock', ['-n', join(w.root, lock as string), 'true']);
      expect(f.status).toBe(0);
    } finally {
      if (existsSync(join(w.root, 'bg.pid')))
        try {
          process.kill(Number(readFileSync(join(w.root, 'bg.pid'), 'utf8')));
        } catch {
          // already gone
        }
    }
  });

  it('M2a: a plain folder with data that is not marked as shared is refused, with a list, and nothing moves', () => {
    const w = world();
    const dir = plainWith(w);
    mkdirSync(join(dir, 'uploads'));
    writeFileSync(join(dir, 'uploads', 'a.png'), 'x');
    writeFileSync(join(dir, 'shop.sqlite'), 'x');
    writeFileSync(join(dir, '.env'), 'A=1\n');
    const over = { currentLink: dir, adoptFolder: true, shared: ['.env'], database: undefined };
    for (const dry of ['0', '1']) {
      const r = run(w, script(w, over), { AOM_DEPLOY_DRY_RUN: dry });
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('look like data the app keeps itself');
      expect(r.out).toContain('uploads');
      expect(r.out).toContain('shop.sqlite');
      expect(r.out).not.toMatch(/: [^\n]*\.env /);
      expect(lstatSync(dir).isDirectory()).toBe(true);
      expect(lstatSync(dir).isSymbolicLink()).toBe(false);
      expect(existsSync(join(w.app, 'releases', 'initial'))).toBe(false);
    }
    expect(restarts(w)).toEqual([]);
  });

  it('M2a: marked as shared, the same folder goes ahead (the database through sqlite3 .backup)', (ctx) => {
    ctx.skip(!hasSqlite, SQLITE_SKIP);
    const w = world();
    const dir = plainWith(w);
    mkdirSync(join(dir, 'uploads'));
    writeFileSync(join(dir, 'uploads', 'a.png'), 'x');
    writeFileSync(join(dir, '.env'), 'A=1\n');
    const over = { currentLink: dir, adoptFolder: true, shared: ['.env'], database: undefined };
    spawnSync('sqlite3', [join(dir, 'shop.sqlite'), 'create table t(a); insert into t values (1),(2);']);
    const ok = run(w, script(w, { ...over, shared: ['.env', 'uploads', 'shop.sqlite'] }));
    expect(ok.code, ok.out).toBe(0);
    expect(readFileSync(join(w.app, 'shared', 'uploads', 'a.png'), 'utf8')).toBe('x');
    const n = spawnSync('sqlite3', [join(w.app, 'shared', 'shop.sqlite'), 'select count(*) from t;'], {
      encoding: 'utf8',
    });
    expect(n.stdout.trim()).toBe('2');
  });

  it('M2b: shared files are copied at the switch (from what runs then), not when the files are prepared', () => {
    const w = world();
    running(w);
    // the build step (after the files are prepared) writes a file into the RUNNING version; only a copy made later sees it
    const r = run(
      w,
      script(w, {
        shared: ['.env', 'late.txt'],
        database: undefined,
        build: [
          { label: 'Late', argv: ['sh', '-c', `echo late > ${join(w.app, 'releases', OLD, 'late.txt')}`] },
        ],
      }),
    );
    expect(r.code, r.out).toBe(0);
    expect(readFileSync(join(w.app, 'shared', 'late.txt'), 'utf8')).toBe('late\n');
    expect(lstatSync(join(w.app, 'releases', SHORT, 'late.txt')).isSymbolicLink()).toBe(true);
  });

  it('M2b: a sqlite database is copied with sqlite3 .backup (consistent)', (ctx) => {
    ctx.skip(!hasSqlite, SQLITE_SKIP);
    const w = world();
    const old = running(w);
    spawnSync('sqlite3', [join(old, 'app.db'), 'create table t(a); insert into t values (1),(2),(3);']);
    const sh = script(w, { shared: ['.env', 'app.db'], database: undefined });
    const r = run(w, sh);
    expect(r.code, r.out).toBe(0);
    const n = spawnSync('sqlite3', [join(w.app, 'shared', 'app.db'), 'select count(*) from t;'], {
      encoding: 'utf8',
    });
    expect(n.stdout.trim()).toBe('3');
  });

  it('M2b: a sqlite database is refused when sqlite3 is not installed', () => {
    // the script matches the database by its extension; no sqlite3 is needed to make the file
    const w2 = world();
    const old2 = running(w2);
    writeFileSync(join(old2, 'app.db'), 'x');
    const tools = join(w2.root, 'tools');
    mkdirSync(tools);
    for (const f of readdirSync('/usr/bin'))
      if (f !== 'sqlite3') symlinkSync(join('/usr/bin', f), join(tools, f));
    const r2 = run(w2, script(w2, { shared: ['.env', 'app.db'], database: undefined }), {
      PATH: `${join(w2.root, 'bin')}:${tools}`,
    });
    expect(r2.code).not.toBe(0);
    expect(r2.out).toContain('sqlite3 is not installed');
    expect(readlinkSync(join(w2.app, 'current'))).toBe(old2);
    expect(restarts(w2)).toEqual([]);
    expect(existsSync(join(w2.app, 'shared', 'app.db'))).toBe(false);
  });

  it('M2c: a folder on another disk is not moved (the check comes before the move)', () => {
    const other = (() => {
      try {
        return mkdtempSync('/dev/shm/aom-direct-');
      } catch {
        return null;
      }
    })();
    const w = world();
    if (!other || statSync(other).dev === statSync(w.app).dev) {
      if (other) rmSync(other, { recursive: true, force: true });
      return; // this machine has no second disk to test with
    }
    try {
      const dir = plainWith(w, other);
      const over = { currentLink: dir, adoptFolder: true, shared: [], database: undefined };
      for (const dry of ['0', '1']) {
        const r = run(w, script(w, over), { AOM_DEPLOY_DRY_RUN: dry });
        expect(r.code).not.toBe(0);
        expect(r.out).toContain('different disk');
        expect(lstatSync(dir).isDirectory()).toBe(true);
        expect(existsSync(join(w.app, 'releases', 'initial'))).toBe(false);
      }
      expect(restarts(w)).toEqual([]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('M2d: a move that is interrupted after the folder was moved puts the folder back where it was', () => {
    const w = world();
    const dir = plainWith(w);
    writeFileSync(join(w.root, 'ln-fails'), '1');
    const r = run(w, script(w, { currentLink: dir, adoptFolder: true, shared: [], database: undefined }));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('putting the previous version back');
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(lstatSync(dir).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toBe('running now');
    expect(existsSync(join(w.app, 'releases', 'initial'))).toBe(false);
    expect(restarts(w)).toEqual([]);
  });

  it('M2d: the same happens when automatic rollback is switched off (a moved folder is always put back)', () => {
    const w = world();
    const dir = plainWith(w);
    writeFileSync(join(w.root, 'ln-fails'), '1');
    const r = run(
      w,
      script(w, {
        currentLink: dir,
        adoptFolder: true,
        shared: [],
        database: undefined,
        healthUrl: undefined,
      }),
    );
    expect(r.code).not.toBe(0);
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toBe('running now');
  });

  it('m3: when the restart itself fails the link goes back, even with no health check and no automatic rollback', () => {
    const w = world();
    const old = running(w);
    writeFileSync(join(w.root, 'restart-fails-once'), '1');
    const r = run(w, script(w, { shared: [], database: undefined, healthUrl: undefined }));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('restarting shop.service failed');
    expect(r.out).toContain('putting the previous version back');
    expect(readlinkSync(join(w.app, 'current'))).toBe(old);
    expect(restarts(w)).toEqual(['shop.service']); // the previous version was started again
  });

  it('m3: without a restart failure and with rollback off, a failed health check leaves the new version (as before)', () => {
    const w = world();
    running(w);
    const r = run(w, script(w, { shared: [], database: undefined, healthUrl: undefined }));
    expect(r.code, r.out).toBe(0);
    expect(readlinkSync(join(w.app, 'current'))).toBe(join(w.app, 'releases', SHORT));
  });

  it('m5: an app folder spelled through a symlink is resolved, and the previous version is never pruned', () => {
    const w = world();
    const old = running(w);
    const alias = join(w.home, 'applink');
    symlinkSync(w.app, alias);
    for (let i = 0; i < 4; i++) {
      const name = `${i}`.repeat(12);
      mkdirSync(join(w.app, 'releases', name), { recursive: true });
      spawnSync('touch', ['-d', `${i + 2} days ago`, join(w.app, 'releases', name)]);
    }
    spawnSync('touch', ['-d', '30 days ago', old]); // the oldest folder is the one that runs now (and then the previous one)
    const r = run(w, script(w, { appDir: alias, keep: 2, shared: [], database: undefined }));
    expect(r.code, r.out).toBe(0);
    expect(existsSync(old)).toBe(true);
    expect(readdirSync(join(w.app, 'releases')).includes(SHORT)).toBe(true);
    expect(readlinkSync(join(w.app, 'current'))).toBe(join(w.app, 'releases', SHORT));
  });

  it('m5: over ssh the server resolves the app folder itself (a symlinked folder works and the link lands in the real one)', () => {
    const w = world();
    const alias = join(w.home, 'applink');
    symlinkSync(w.app, alias);
    const r = run(
      w,
      script(
        w,
        { appDir: alias, manager: systemd({ scope: 'user' }), shared: [], database: undefined },
        true,
      ),
    );
    expect(r.code, r.out).toBe(0);
    expect(readlinkSync(join(w.app, 'current'))).toBe(join(w.app, 'releases', SHORT));
  });

  it('m6: the dry run asks sudo whether this very command is allowed without a password', () => {
    const w = world();
    running(w);
    writeFileSync(join(w.root, 'sudo-denies-command'), '1');
    const r = run(w, script(w), { AOM_DEPLOY_DRY_RUN: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('does not allow this command');
    expect(w.calls()).toContain('sudo -n -l systemctl restart shop.service');
    expect(restarts(w)).toEqual([]);
  });

  it('m6: the dry run of a user service says when there is no user session', () => {
    const w = world();
    running(w);
    writeFileSync(join(w.root, 'no-user-session'), '1');
    const r = run(w, script(w, { manager: systemd({ scope: 'user' }) }), { AOM_DEPLOY_DRY_RUN: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('systemctl --user does not work');
  });

  it('m11: files that are not a git checkout are not sent (they could hold secrets)', () => {
    const w = world();
    running(w);
    rmSync(join(w.checkout, '.git'), { recursive: true, force: true });
    writeFileSync(join(w.checkout, '.env'), 'SECRET=1\n');
    const r = run(w, script(w, { shared: [], database: undefined }));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('not a git checkout');
    expect(readlinkSync(join(w.app, 'current'))).toBe(join(w.app, 'releases', OLD));
    expect(existsSync(join(w.app, 'releases', SHORT, '.env'))).toBe(false);
  });
});
