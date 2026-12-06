import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { realExecutor } from '../src/toolchain/exec.ts';
import { stageLockPath, withStageLock } from '../src/toolchain/stage-lock.ts';
import {
  type Archive,
  runUserInstall,
  stageDir,
  toolchainsRoot,
  type UserInstallDeps,
  UserInstallError,
} from '../src/toolchain/user-install.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const tarFile = (() => {
  const src = tmp('aom-lock-src-');
  writeFileSync(join(src, 'tool'), '#!x', { mode: 0o755 });
  const out = join(tmp('aom-lock-arc-'), 'a.tar.gz');
  execFileSync('tar', ['-czf', out, '-C', src, 'tool']);
  return out;
})();
const sum = createHash('sha256').update(readFileSync(tarFile)).digest('hex');

const archive = (tool: string, version: string): Archive => ({
  url: `https://example.test/${tool}-${version}.tar.gz`,
  checksum: { algo: 'sha256', hex: sum },
  format: 'tar',
  tool,
  version,
});

/** A fake clock whose sleep moves time forward and yields to the event loop. */
function clock() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    over: {
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
        await new Promise((r) => setImmediate(r));
      },
    },
  };
}

function world(over: Partial<UserInstallDeps> = {}) {
  const home = realpathSync(tmp('aom-lock-home-'));
  const downloads: string[] = [];
  const gates = new Map<string, Promise<void>>();
  const deps: UserInstallDeps = {
    fetchText: async () => '',
    download: async (url, dest) => {
      downloads.push(url);
      const g = gates.get(url);
      if (g) await g;
      copyFileSync(tarFile, dest);
    },
    exec: realExecutor,
    home: () => home,
    accountHome: () => home,
    uid: () => 1000,
    platform: 'linux',
    arch: 'x64',
    ...over,
  };
  const root = toolchainsRoot(home);
  const stage = stageDir(root);
  const log: string[] = [];
  const run = (a: Archive, d: UserInstallDeps = deps) =>
    runUserInstall({ archives: [a] }, d, (l) => log.push(l));
  const lockOf = (a: Archive) => stageLockPath(stage, a.tool, a.version);
  const plant = (a: Archive, content: string) => {
    mkdirSync(stage, { recursive: true });
    writeFileSync(lockOf(a), content);
  };
  return { home, root, stage, deps, downloads, gates, log, run, lockOf, plant };
}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const tick = () => new Promise((r) => setImmediate(r));

describe('staging lock per tool and version', () => {
  it('two concurrent installs of one tool: the second waits, one download, both installed', async () => {
    const w = world();
    const a = archive('t', '1');
    const gate = deferred();
    w.gates.set(a.url, gate.promise);
    const c = clock();
    const d = { ...w.deps, stageLock: { ...c.over, noticeEveryMs: 1e12 } };
    const first = w.run(a, d);
    await tick();
    await tick();
    const second = w.run(a, d);
    for (let i = 0; i < 20; i++) await tick();
    expect(c.sleeps.length).toBeGreaterThan(0);
    gate.resolve();
    await Promise.all([first, second]);
    expect(w.downloads).toHaveLength(1);
    expect(w.log.filter((l) => l.includes('waiting for another install'))).toHaveLength(1);
    expect(w.log.filter((l) => l.includes('already installed (by another install)'))).toHaveLength(1);
    expect(existsSync(join(w.root, 't', '1', 'tool'))).toBe(true);
    expect(readdirSync(w.stage)).toEqual([]);
  });

  it('a lock with a dead pid is removed and the install goes ahead at once', async () => {
    const w = world();
    const a = archive('t', '1');
    w.plant(a, JSON.stringify({ pid: 999999, token: 'x' }));
    const c = clock();
    await w.run(a, { ...w.deps, stageLock: { ...c.over, isAlive: () => false } });
    expect(c.sleeps).toEqual([]);
    expect(w.log.some((l) => l.includes('removed a stale lock'))).toBe(true);
    expect(existsSync(w.lockOf(a))).toBe(false);
    expect(w.downloads).toHaveLength(1);
  });

  it('an unparseable lock is stale', async () => {
    const w = world();
    const a = archive('t', '1');
    w.plant(a, 'garbage');
    const c = clock();
    await w.run(a, { ...w.deps, stageLock: { ...c.over, isAlive: () => true } });
    expect(c.sleeps).toEqual([]);
    expect(existsSync(w.lockOf(a))).toBe(false);
    expect(existsSync(join(w.root, 't', '1'))).toBe(true);
  });

  it('a lock with our own pid that this process does not hold is stale', async () => {
    const w = world();
    const a = archive('t', '1');
    w.plant(a, JSON.stringify({ pid: process.pid, token: 'not-held' }));
    const c = clock();
    await w.run(a, { ...w.deps, stageLock: { ...c.over, isAlive: () => true } });
    expect(c.sleeps).toEqual([]);
  });

  it('a reused pid (different start time) is stale; an unknown start time never is', async () => {
    const w = world();
    const a = archive('t', '1');
    w.plant(a, JSON.stringify({ pid: 4242, token: 'x', startTime: 'old' }));
    const c = clock();
    await w.run(a, {
      ...w.deps,
      stageLock: { ...c.over, isAlive: () => true, startTime: async () => 'new' },
    });
    expect(c.sleeps).toEqual([]);

    const w2 = world();
    w2.plant(a, JSON.stringify({ pid: 4242, token: 'x', startTime: 'old' }));
    const c2 = clock();
    await expect(
      w2.run(a, {
        ...w2.deps,
        stageLock: { ...c2.over, isAlive: () => true, startTime: async () => null, timeoutMs: 1000 },
      }),
    ).rejects.toBeInstanceOf(UserInstallError);
  });

  it('a live holder past the timeout: UserInstallError naming tool, version, path and pid; lock stays', async () => {
    const w = world();
    const a = archive('t', '1');
    const content = JSON.stringify({
      pid: 4242,
      host: 'ws',
      startedAt: '2026-01-01T00:00:00.000Z',
      token: 'x',
    });
    w.plant(a, content);
    const c = clock();
    const err = await w
      .run(a, { ...w.deps, stageLock: { ...c.over, isAlive: () => true, timeoutMs: 1000 } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserInstallError);
    const m = (err as Error).message;
    expect(m).toContain('t 1');
    expect(m).toContain(w.lockOf(a));
    expect(m).toContain('4242');
    expect(readFileSync(w.lockOf(a), 'utf8')).toBe(content);
    expect(w.downloads).toEqual([]);
  });

  it('a failing install releases the lock and the next one starts at once', async () => {
    const a = archive('t', '1');
    const w = world();
    let fail = true;
    const d: UserInstallDeps = {
      ...w.deps,
      download: async (url, dest) => {
        if (fail) throw new Error('network down');
        await w.deps.download(url, dest);
      },
    };
    await expect(w.run(a, d)).rejects.toThrow('network down');
    expect(readdirSync(w.stage)).toEqual([]);
    fail = false;
    const c = clock();
    await w.run(a, { ...d, stageLock: c.over });
    expect(c.sleeps).toEqual([]);
    expect(existsSync(join(w.root, 't', '1'))).toBe(true);
  });

  it('a checksum mismatch releases the lock', async () => {
    const w = world();
    const a = { ...archive('t', '1'), checksum: { algo: 'sha256' as const, hex: '0'.repeat(64) } };
    await expect(w.run(a)).rejects.toThrow('checksum mismatch');
    expect(readdirSync(w.stage)).toEqual([]);
  });

  it('different tools and versions do not block each other', async () => {
    const w = world();
    const t1 = archive('t', '1');
    const gate = deferred();
    w.gates.set(t1.url, gate.promise);
    const c = clock();
    const d = { ...w.deps, stageLock: c.over };
    const first = w.run(t1, d);
    await tick();
    await w.run(archive('t', '2'), d);
    await w.run(archive('u', '1'), d);
    expect(c.sleeps).toEqual([]);
    expect(existsSync(join(w.root, 't', '2'))).toBe(true);
    gate.resolve();
    await first;
    expect(readdirSync(w.stage)).toEqual([]);
  });

  it('two acquirers of one stale lock never overlap', async () => {
    const stage = tmp('aom-lock-stage-');
    const lock = stageLockPath(stage, 't', '1');
    writeFileSync(lock, 'garbage');
    let inside = 0;
    let maxInside = 0;
    const c = clock();
    const one = () =>
      withStageLock(
        { stage, tool: 't', version: '1' },
        { ...c.over, isAlive: () => true },
        () => {},
        async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          for (let i = 0; i < 5; i++) await tick();
          inside--;
        },
      );
    await Promise.all([one(), one(), one()]);
    expect(maxInside).toBe(1);
    expect(readdirSync(stage)).toEqual([]);
  });

  it('cross-process: a child holding the lock makes the install wait, then it finishes', async () => {
    const w = world();
    const a = archive('t', '1');
    mkdirSync(w.stage, { recursive: true });
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const fs=require('fs');const p=process.argv[1];fs.writeFileSync(p,JSON.stringify({pid:process.pid,token:'child'}),{flag:'wx'});console.log('held');process.stdin.once('data',()=>{fs.unlinkSync(p);process.exit(0)});`,
        w.lockOf(a),
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    await new Promise<void>((r) => child.stdout.once('data', () => r()));
    let release: () => void = () => {};
    const waiting = new Promise<void>((r) => {
      release = r;
    });
    const install = runUserInstall(
      { archives: [a] },
      { ...w.deps, stageLock: { pollMinMs: 20, pollMaxMs: 50, noticeEveryMs: 0 } },
      (l) => {
        w.log.push(l);
        if (l.includes('waiting for another install')) release();
      },
    );
    await waiting;
    expect(w.downloads).toEqual([]);
    child.stdin.write('go\n');
    await install;
    expect(w.downloads).toHaveLength(1);
    expect(readdirSync(w.stage)).toEqual([]);
  }, 30_000);

  it('cross-process: a killed holder leaves a stale lock that is taken over', async () => {
    const w = world();
    const a = archive('t', '1');
    mkdirSync(w.stage, { recursive: true });
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const fs=require('fs');fs.writeFileSync(process.argv[1],JSON.stringify({pid:process.pid,token:'child'}),{flag:'wx'});console.log('held');setInterval(()=>{},1000)`,
        w.lockOf(a),
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((r) => child.stdout.once('data', () => r()));
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGKILL');
    await exited;
    await w.run(a);
    expect(w.downloads).toHaveLength(1);
    expect(readdirSync(w.stage)).toEqual([]);
  }, 30_000);

  it('cross-process: while this process holds the lock, another process cannot create it', async () => {
    const stage = tmp('aom-lock-stage-');
    const lock = stageLockPath(stage, 't', '1');
    await withStageLock(
      { stage, tool: 't', version: '1' },
      undefined,
      () => {},
      async () => {
        const code = await new Promise<string>((r) => {
          const c = spawn(
            process.execPath,
            [
              '-e',
              `try{require('fs').writeFileSync(process.argv[1],'x',{flag:'wx'});console.log('created')}catch(e){console.log(e.code)}`,
              lock,
            ],
            { stdio: ['ignore', 'pipe', 'inherit'] },
          );
          let out = '';
          c.stdout.on('data', (b) => {
            out += b;
          });
          c.on('exit', () => r(out.trim()));
        });
        expect(code).toBe('EEXIST');
      },
    );
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it('cross-process: a waiting process with the real default sleep keeps running until the lock is released', async () => {
    const stage = tmp('aom-lock-stage-');
    const lock = stageLockPath(stage, 't', '1');
    // held by this (live) process
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'parent' }));
    const mod = new URL('../src/toolchain/stage-lock.ts', import.meta.url).href;
    const code = `import(process.argv[1]).then(async (m) => {
      await m.withStageLock({ stage: process.argv[2], tool: 't', version: '1' }, { pollMinMs: 20, pollMaxMs: 50, noticeEveryMs: 0 },
        (l) => console.log(l), async () => { console.log('ran'); });
      console.log('done');
    });`;
    const child = spawn(process.execPath, ['-e', code, mod, stage], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    let exitCode: number | null = null;
    const exited = new Promise<void>((r) =>
      child.once('exit', (c) => {
        exitCode = c;
        r();
      }),
    );
    const sawWaiting = new Promise<void>((r) =>
      child.stdout.on('data', (b) => {
        out += b;
        if (out.includes('waiting for another install')) r();
      }),
    );
    await sawWaiting;
    // the child must still be alive while it waits
    await new Promise((r) => setTimeout(r, 500));
    expect(exitCode).toBeNull();
    unlinkSync(lock);
    await exited;
    expect(exitCode).toBe(0);
    expect(out).toContain('ran');
    expect(out).toContain('done');
  }, 30_000);
});
