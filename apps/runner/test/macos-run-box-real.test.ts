import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { probeMacRunBox, SANDBOX_EXEC } from '../src/box/macos-launch.ts';
import { capture } from '../src/checks/run.ts';
import { runnerPaths } from '../src/paths.ts';
import { RunManager } from '../src/runs/manager.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
import type { StepState } from '../src/runs/state.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-938, M1-M7: the macOS run box with the real `sandbox-exec`. These need a Mac; on Linux they are skipped (the unit
 * tests of the generated profile and the launch are in macos-run-box.test.ts).
 */
const onMac = process.platform === 'darwin' && existsSync(SANDBOX_EXEC);
const macOnly = it.skipIf(!onMac);

function world() {
  const root = tmp('mrr-root-');
  const home = tmp('mrr-home-');
  mkdirSync(join(home, '.ssh'), { recursive: true });
  mkdirSync(join(home, '.aws'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'id'), 'private key');
  writeFileSync(join(home, '.aws', 'credentials'), 'aws secret');
  // the worktree where the runner really puts it: below the runner root, which the box hides
  const src = join(root, 'worktrees', 'app');
  const bin = join(src, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'hello'), '#!/usr/bin/env node\nconsole.log("hello from " + process.cwd());\n', {
    mode: 0o755,
  });
  const logs = tmp('mrr-log-');
  const outside = tmp('mrr-outside-');
  return { root, home, src, logs, outside };
}

function manager(w: ReturnType<typeof world>, pathDirs: string[] = []) {
  const mgr = new RunManager({
    paths: runnerPaths(w.root),
    findRepo: async () => undefined,
    send: () => {},
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 1,
    portRange: () => ({ from: 43000, to: 43010 }),
    realHome: w.home,
    pathDirs: () => pathDirs,
    sandboxMode: () => ({ mode: 'required' as const, allowUnsandboxed: false }),
    launcher: new ServiceLauncher({ platform: 'darwin', noScope: true }),
  } as ConstructorParameters<typeof RunManager>[0]);
  const m = mgr as unknown as Record<string, unknown>;
  m.save = () => {};
  m.report = () => {};
  return mgr;
}

const runEnv = (w: ReturnType<typeof world>) => ({
  envId: 'abcdef0123456789',
  runTmp: tmp('mrr-run-'),
  sources: [{ path: w.src }],
  steps: [],
  services: [],
});

/** A step through the real spawn: its exit code and its log. */
async function step(mgr: RunManager, w: ReturnType<typeof world>, env: unknown, script: string) {
  const s: StepState = {
    name: 'step',
    repoId: 'r',
    cwd: '.',
    cmd: ['/bin/sh', '-c', script],
    timeoutSec: 60,
    when: 'always',
    status: 'running',
    startedAt: Date.now(),
    logFile: join(w.logs, `s-${Math.abs(script.length * 7919 + script.charCodeAt(0))}.log`),
  };
  await (
    mgr as unknown as { runStep(e: unknown, s: StepState, cwd: string, x: object): Promise<void> }
  ).runStep(env, s, w.src, {});
  return { code: s.exitCode, log: readFileSync(s.logFile, 'utf8') };
}

describe('the macOS run box with the real sandbox-exec (needs a Mac; skipped elsewhere)', () => {
  macOnly('M7 real sandbox-exec: the run box is available and its probe holds', async () => {
    expect(probeMacRunBox('darwin')).toMatchObject({ ok: true });
    expect(await new ServiceLauncher({ platform: 'darwin' }).sandboxAvailable()).toBe(true);
  });

  macOnly('M1 real sandbox-exec: node and npm installed after the manager started are on PATH', async () => {
    const w = world();
    const dirs: string[] = [];
    const mgr = manager(w, dirs);
    // the "install": a toolchains bin folder appears after the manager exists
    const bin = join(w.home, '.local', 'share', 'guildwise', 'toolchains', 'bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, 'node'));
    const npm = join(dirname(process.execPath), 'npm');
    if (existsSync(npm)) symlinkSync(realpathSync(npm), join(bin, 'npm'));
    dirs.push(bin);
    const r = await step(
      mgr,
      w,
      runEnv(w),
      existsSync(npm) ? 'node --version && npm --version' : 'node --version',
    );
    expect(r.log).toMatch(/v\d+\.\d+/);
    expect(r.code).toBe(0);
  });

  macOnly('M2 real sandbox-exec: a service listens on loopback and the runner reaches it', async () => {
    const w = world();
    const mgr = manager(w);
    const port = await new Promise<number>((res) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });
    const l = await (
      mgr as unknown as {
        launch(
          e: unknown,
          a: string[],
          x: object,
          o: object,
        ): Promise<{ cmd: string; args: string[]; env: Record<string, string> }>;
      }
    ).launch(
      runEnv(w),
      [
        process.execPath,
        '-e',
        `require('http').createServer((q,s)=>s.end('ok')).listen(${port},'127.0.0.1')`,
      ],
      {},
      { docker: false, service: 'web' },
    );
    const child = spawn(l.cmd, l.args, { env: l.env, cwd: w.src, stdio: 'ignore' });
    try {
      let body = '';
      for (let i = 0; i < 50 && body !== 'ok'; i++) {
        await new Promise((r) => setTimeout(r, 100));
        body = await fetch(`http://127.0.0.1:${port}/`)
          .then((x) => x.text())
          .catch(() => '');
      }
      expect(body).toBe('ok');
    } finally {
      child.kill('SIGKILL');
    }
  });

  macOnly(
    'M3 real sandbox-exec: credentials, the runner root, outside writes and the Docker socket are refused',
    async () => {
      const w = world();
      const mgr = manager(w);
      const env = runEnv(w);
      // a fake Docker socket in the owner's home
      const sockDir = join(w.home, '.docker', 'run');
      mkdirSync(sockDir, { recursive: true });
      const sock = join(sockDir, 'docker.sock');
      const server = createServer(() => {}).listen(sock);
      // a Unix socket outside the box's folders
      const other = join(w.outside, 'o.sock');
      const otherServer = createServer(() => {}).listen(other);
      try {
        const connect = (p: string) =>
          `${process.execPath} -e "const c=require('net').connect('${p}');c.on('connect',()=>process.exit(0));c.on('error',()=>process.exit(1))"`;
        for (const denied of [
          `cat ${w.home}/.ssh/id`,
          `cat ${w.home}/.aws/credentials`,
          `ls ${w.root}`,
          `touch ${w.outside}/x`,
          'touch /private/tmp/aom-run-box-x',
          connect(sock),
          connect(other),
        ]) {
          const r = await step(mgr, w, env, denied);
          expect(r.code, denied).not.toBe(0);
        }
        for (const allowed of [`touch ${w.src}/ok`, 'touch "$TMPDIR/ok"', 'touch "$HOME/ok"']) {
          const r = await step(mgr, w, env, allowed);
          expect(r.code, allowed).toBe(0);
        }
      } finally {
        server.close();
        otherServer.close();
      }
    },
  );

  macOnly('M4 real sandbox-exec: a check ends with its own exit code and reaches loopback only', async () => {
    const w = world();
    const mgr = manager(w);
    const run = async (argv: string[]) => {
      const l = await mgr.checkLaunch({ key: 'k', worktree: w.src, argv, network: 'none' });
      return capture(l, w.src, 30_000, undefined, spawn);
    };
    expect((await run([process.execPath, '-e', 'process.exit(3)'])).exitCode).toBe(3);
    const far = await run([
      process.execPath,
      '-e',
      "const c=require('net').connect(80,'1.1.1.1');c.on('connect',()=>process.exit(0));c.on('error',e=>{console.log(e.code);process.exit(1)})",
    ]);
    expect(far.exitCode).toBe(1);
    const srv = createHttpServer((_q, s) => s.end('ok'));
    const port = await new Promise<number>((r) =>
      srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)),
    );
    try {
      const near = await run([
        process.execPath,
        '-e',
        `fetch('http://127.0.0.1:${port}/').then(r=>r.text()).then(t=>process.exit(t==='ok'?0:2),()=>process.exit(1))`,
      ]);
      expect(near.exitCode).toBe(0);
    } finally {
      srv.close();
    }
  });

  macOnly('M5 real sandbox-exec: localhost resolves in a check', async () => {
    const w = world();
    const l = await manager(w).checkLaunch({
      key: 'dns',
      worktree: w.src,
      argv: [process.execPath, '-e', "require('dns').lookup('localhost',(e)=>process.exit(e?1:0))"],
      network: 'none',
    });
    expect((await capture(l, w.src, 30_000, undefined, spawn)).exitCode).toBe(0);
  });

  macOnly(
    'M8 real sandbox-exec: a node_modules/.bin script (#!/usr/bin/env node) in a worktree below the runner root runs',
    async () => {
      const w = world();
      const r = await step(
        manager(w, [dirname(process.execPath)]),
        w,
        runEnv(w),
        `./node_modules/.bin/hello && ${process.execPath} -e "require('fs').lstatSync(process.cwd())"`,
      );
      expect(r.log).toContain('hello from');
      expect(r.code).toBe(0);
    },
  );

  macOnly(
    'M6 real sandbox-exec: HOME, TMPDIR and os.tmpdir() are the run folders; /tmp is not replaced',
    async () => {
      const w = world();
      const env = runEnv(w);
      const real = realpathSync(env.runTmp);
      const r = await step(
        manager(w),
        w,
        env,
        `${process.execPath} -e "console.log(JSON.stringify({h:process.env.HOME,t:process.env.TMPDIR,o:require('os').tmpdir(),tmp:require('fs').realpathSync('/tmp')}))"`,
      );
      expect(r.code).toBe(0);
      const line = r.log.split('\n').find((x) => x.startsWith('{')) as string;
      const got = JSON.parse(line);
      expect(got.h).toBe(join(real, 'home'));
      expect(got.t).toBe(join(real, 'tmp'));
      expect(got.o).toBe(join(real, 'tmp'));
      expect(got.tmp).toBe('/private/tmp');
    },
  );
});
