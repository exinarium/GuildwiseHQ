import type { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { probeMacRunBox, SANDBOX_EXEC } from '../src/box/macos-launch.ts';
import { hiddenParentsOf, macScopedProfile } from '../src/box/macos-profile.ts';
import { CI_NO_SANDBOX, CiExecutor, ciNoSandboxText } from '../src/ci/executor.ts';
import { runnerPaths } from '../src/paths.ts';
import { MAC_CHECK_NETWORK_WARNING, RunManager, stepFailure } from '../src/runs/manager.ts';
import {
  LINUX_NO_BOX,
  macRunProfileInput,
  type SandboxSpec,
  ServiceLauncher,
  seatbeltCommand,
} from '../src/runs/sandbox.ts';
import type { StepState } from '../src/runs/state.ts';
import { ToolchainRegistry } from '../src/toolchain/registry.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-938: the macOS run box (Seatbelt, `sandbox-exec`), tested on Linux with the platform set to darwin and the probe
 * injected. The real `sandbox-exec` tests are in macos-run-box-real.test.ts (a Mac only).
 */

const NO_LINUX_WORDS = /bubblewrap|\bapt\b|bwrap/i;

const seatbeltOk = () =>
  new ServiceLauncher({
    platform: 'darwin',
    probeSeatbelt: async () => ({ ok: true, reason: 'Seatbelt run box (sandbox-exec)' }),
    noScope: true,
  });
const seatbeltMissing = () =>
  new ServiceLauncher({
    platform: 'darwin',
    probeSeatbelt: async () => ({ ok: false, reason: 'sandbox-exec is missing (macOS only)' }),
    noScope: true,
  });

interface Spawned {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  stdio: unknown;
}

/** A fake spawn that records the call and exits with `code` on the next tick. */
function fakeSpawn(spawned: Spawned[], code = 0): typeof nodeSpawn {
  return ((cmd: string, args: string[], opts: { env: Record<string, string>; stdio: unknown }) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    spawned.push({ cmd, args, env: opts.env, stdio: opts.stdio });
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = undefined;
    child.kill = () => true;
    child.unref = () => {};
    setImmediate(() => {
      child.emit('exit', code, null);
      child.emit('close', code, null);
    });
    return child;
  }) as unknown as typeof nodeSpawn;
}

function world() {
  const root = tmp('mrb-root-');
  const home = tmp('mrb-home-');
  for (const d of ['.ssh', '.aws']) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, '.ssh', 'id'), 'key');
  const src = tmp('mrb-src-');
  const logs = tmp('mrb-log-');
  return { root, home, src, logs };
}

function manager(
  w: ReturnType<typeof world>,
  launcher: ServiceLauncher,
  o: { spawned?: Spawned[]; pathDirs?: string[]; warns?: string[]; mode?: 'required' | 'best_effort' } = {},
) {
  const mgr = new RunManager({
    paths: runnerPaths(w.root),
    findRepo: async () => undefined,
    send: () => {},
    log: { info() {}, warn: (m: string) => o.warns?.push(m), error() {} },
    maxEnvironments: () => 1,
    portRange: () => ({ from: 43000, to: 43010 }),
    realHome: w.home,
    pathDirs: () => o.pathDirs ?? [],
    sandboxMode: () => ({
      mode: o.mode ?? ('required' as const),
      allowUnsandboxed: o.mode === 'best_effort',
    }),
    launcher,
    ...(o.spawned ? { spawnImpl: fakeSpawn(o.spawned) } : {}),
  } as ConstructorParameters<typeof RunManager>[0]);
  // the state store and the server report are not under test here
  const m = mgr as unknown as Record<string, unknown>;
  m.save = () => {};
  m.report = () => {};
  return mgr;
}

const runEnv = (w: ReturnType<typeof world>) => ({
  envId: 'abcdef0123456789',
  runTmp: tmp('mrb-run-'),
  sources: [{ path: w.src }],
  steps: [],
  services: [],
});

const stepOf = (w: ReturnType<typeof world>, cmd: string[]): StepState => ({
  name: 'install',
  repoId: 'r',
  cwd: '.',
  cmd,
  timeoutSec: 30,
  when: 'always',
  status: 'running',
  startedAt: Date.now(),
  logFile: join(w.logs, 'install.log'),
});

type Priv = {
  runStep(e: unknown, s: StepState, cwd: string, x: Record<string, string>): Promise<void>;
  launch(
    e: unknown,
    a: string[],
    x: Record<string, string>,
    o: unknown,
  ): Promise<{ cmd: string; args: string[]; env: Record<string, string>; fdArgs?: string[] }>;
};
const priv = (m: RunManager) => m as unknown as Priv;

const profileOf = (args: string[]): string => {
  expect(args[0]).toBe('-f');
  return readFileSync(args[1] as string, 'utf8');
};

describe('T1 (reproduction): an install step on macOS with the default "required"', () => {
  it('starts in sandbox-exec and finishes with its own exit code (was: exit 127 with the bubblewrap text)', async () => {
    const w = world();
    const spawned: Spawned[] = [];
    const mgr = manager(w, seatbeltOk(), { spawned });
    const env = runEnv(w);
    const step = stepOf(w, ['npm', 'install']);
    await priv(mgr).runStep(env, step, w.src, {});
    const log = readFileSync(step.logFile, 'utf8');
    expect(log).not.toMatch(NO_LINUX_WORDS);
    expect(step.exitCode).toBe(0);
    expect(step.status).toBe('ok');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.cmd).toBe(SANDBOX_EXEC);
    expect(spawned[0]?.args.slice(2)).toEqual(['npm', 'install']);
  });

  it('checkLaunch (a handoff check) resolves sandboxed in sandbox-exec and does not throw', async () => {
    const w = world();
    const l = await manager(w, seatbeltOk()).checkLaunch({
      key: 'lint',
      worktree: w.src,
      argv: ['pnpm', 'lint'],
    });
    expect(l.sandbox).toBe('sandboxed');
    expect(l.cmd).toBe(SANDBOX_EXEC);
    expect(l.fdArgs).toBeUndefined();
  });
});

describe('T2/T3: service launch and its environment', () => {
  it('a service runs in sandbox-exec with a profile under <runner root>/run-boxes, no fd 3, host network', async () => {
    const w = world();
    const mgr = manager(w, seatbeltOk());
    const env = runEnv(w);
    const l = await priv(mgr).launch(
      env,
      ['node', 'server.js'],
      { PORT: '43001' },
      { docker: false, service: 'web' },
    );
    expect(l.cmd).toBe(SANDBOX_EXEC);
    expect(l.fdArgs).toBeUndefined();
    expect(l.args[1]?.startsWith(join(w.root, 'run-boxes'))).toBe(true);
    expect(l.args.slice(2)).toEqual(['node', 'server.js']);
    const p = profileOf(l.args);
    expect(p).toContain('(allow network-bind network-inbound (local ip "*:*"))');
    expect(p).toContain('(allow network-outbound (remote ip "*:*"))');
    // the variables are the spawn environment, never the command line
    expect(l.env.PORT).toBe('43001');
    expect(l.args.join(' ')).not.toContain('43001');
  });

  it('HOME and TMPDIR are the real run tmp folders; nothing says /tmp/home; the profile binds nothing over /tmp', async () => {
    const w = world();
    const mgr = manager(w, seatbeltOk());
    const env = runEnv(w);
    const l = await priv(mgr).launch(env, ['true'], {}, { docker: false });
    const real = realpathSync(env.runTmp);
    expect(l.env.HOME).toBe(join(real, 'home'));
    expect(l.env.TMPDIR).toBe(join(real, 'tmp'));
    expect(l.env.TMP).toBe(join(real, 'tmp'));
    expect(l.env.XDG_CACHE_HOME).toBe(join(real, 'home', '.cache'));
    expect(existsSync(join(real, 'tmp'))).toBe(true);
    for (const v of Object.values(l.env)) expect(v.startsWith('/tmp/home')).toBe(false);
    const p = profileOf(l.args);
    expect(p).toContain(`(allow file-write* (subpath ${JSON.stringify(real)}))`);
    expect(p).not.toContain('(subpath "/tmp")');
  });

  it('Linux is unchanged: bwrap over fd 3 with HOME=/tmp/home', async () => {
    const w = world();
    const mgr = manager(
      w,
      new ServiceLauncher({
        platform: 'linux',
        probeBwrap: async () => true,
        probeNetns: async () => true,
        noScope: true,
      }),
    );
    const l = await priv(mgr).launch(runEnv(w), ['true'], {}, { docker: false });
    expect(l.cmd).toBe('bwrap');
    expect(l.args.slice(0, 2)).toEqual(['--args', '3']);
    expect(l.fdArgs).toContain('/tmp/home');
  });
});

describe('T4: fail closed', () => {
  it('no Seatbelt box under "required": the step cannot start, with a macOS reason and no bubblewrap/apt', async () => {
    const w = world();
    const spawned: Spawned[] = [];
    const mgr = manager(w, seatbeltMissing(), { spawned });
    const step = stepOf(w, ['npm', 'install']);
    await priv(mgr).runStep(runEnv(w), step, w.src, {});
    expect(spawned).toHaveLength(0);
    expect(step.exitCode).toBe(127);
    expect(step.startError).toContain('sandbox-exec is missing');
    expect(step.startError).toContain('macOS Seatbelt');
    expect(step.startError).not.toMatch(NO_LINUX_WORDS);
    expect(readFileSync(step.logFile, 'utf8')).toContain('could not start:');
    await expect(
      manager(w, seatbeltMissing()).checkLaunch({ key: 'k', worktree: w.src, argv: ['true'] }),
    ).rejects.toThrow(/macOS Seatbelt/);
  });

  it('best_effort with allowUnsandboxed still runs without a box (the owner opt-out, as today)', async () => {
    const w = world();
    const l = await manager(w, seatbeltMissing(), { mode: 'best_effort' }).checkLaunch({
      key: 'k',
      worktree: w.src,
      argv: ['true'],
    });
    expect(l.sandbox).toBe('off');
  });

  it('box(): seatbelt on darwin with a working probe, null without; null on other platforms; Linux text unchanged', async () => {
    expect(await seatbeltOk().box()).toBe('seatbelt');
    expect(await seatbeltOk().sandboxAvailable()).toBe(true);
    expect(await seatbeltOk().networkIsolationAvailable()).toBe(false);
    expect(await seatbeltMissing().box()).toBeNull();
    expect(await seatbeltMissing().sandboxAvailable()).toBe(false);
    const win = new ServiceLauncher({ platform: 'win32' });
    expect(await win.box()).toBeNull();
    expect(await win.unavailableReason()).not.toMatch(NO_LINUX_WORDS);
    const linux = new ServiceLauncher({ platform: 'linux', probeBwrap: async () => false });
    expect(await linux.box()).toBeNull();
    expect(await linux.unavailableReason()).toBe(LINUX_NO_BOX);
  });

  it('the default darwin probe without /usr/bin/sandbox-exec finds no box (the stand-in other tests rely on)', async () => {
    if (existsSync(SANDBOX_EXEC)) return; // a real Mac: covered by macos-run-box-real.test.ts
    const l = new ServiceLauncher({ platform: 'darwin' });
    expect(await l.sandboxAvailable()).toBe(false);
    expect(await l.unavailableReason()).toContain('sandbox-exec is missing (macOS only)');
  });
});

describe('T5: the run profile (generated from the same SandboxSpec as bubblewrap)', () => {
  const spec = (w: ReturnType<typeof world>, network?: 'none'): SandboxSpec => {
    const wt = join(w.root, 'worktrees', 'a');
    const cache = join(w.root, 'cache');
    const git = tmp('mrb-git-');
    mkdirSync(wt, { recursive: true });
    mkdirSync(cache, { recursive: true });
    mkdirSync(join(w.home, '.docker', 'run'), { recursive: true });
    return {
      runnerRoot: w.root,
      realHome: w.home,
      worktrees: [wt],
      cacheRoot: cache,
      runTmp: tmp('mrb-rt-'),
      gitDirs: [git],
      systemMasks: ['/var/run/docker.sock'],
      ...(network ? { network } : {}),
    };
  };

  it('hides credentials and the runner root, re-opens the worktrees and cache, writes only to the allowed folders', () => {
    const w = world();
    const s = spec(w);
    const p = macScopedProfile(macRunProfileInput(s));
    const hide = p.split('\n').find((l) => l.startsWith('(deny file-read*')) as string;
    const home = realpathSync(w.home);
    expect(hide).toContain(JSON.stringify(join(home, '.ssh')));
    expect(hide).toContain(JSON.stringify(join(home, '.aws')));
    expect(hide).toContain(JSON.stringify(realpathSync(w.root)));
    const reopen = p.split('\n').find((l) => l.startsWith('(allow file-read* (')) as string;
    const wt = realpathSync(s.worktrees[0] as string);
    const cache = realpathSync(s.cacheRoot);
    expect(reopen).toContain(JSON.stringify(wt));
    expect(reopen).toContain(JSON.stringify(cache));
    const writes = p
      .split('\n')
      .filter((l) => l.startsWith('(allow file-write* (subpath'))
      .map((l) => /"([^"]+)"/.exec(l)?.[1]);
    expect(writes.sort()).toEqual([realpathSync(s.runTmp), wt, cache].sort());
    expect(p).toContain(
      `(deny file-write* (subpath ${JSON.stringify(realpathSync(s.gitDirs?.[0] as string))}))`,
    );
    // programs may start from any readable path, the hidden ones excepted (bubblewrap's read-only root)
    const lines = p.split('\n');
    const ex = lines.indexOf('(allow process-exec)');
    expect(ex).toBeGreaterThan(0);
    expect(lines[ex + 1]).toMatch(/^\(deny process-exec .*\.ssh/);
    // ...and from the worktrees and cache below the hidden runner root (a node_modules/.bin script)
    expect(lines[ex + 2]).toContain(`(subpath ${JSON.stringify(wt)})`);
    expect(lines[ex + 2]).toMatch(/^\(allow process-exec /);
    // the runner root and its worktrees folder resolve (lstat), nothing else in them is read
    const root = realpathSync(w.root);
    expect(p).toContain(
      `(allow file-read-metadata (literal ${JSON.stringify(root)}) (literal ${JSON.stringify(join(root, 'worktrees'))}))`,
    );
    // the host network, the resolver; container sockets are denied last
    expect(p).toContain('(allow network-outbound (literal "/private/var/run/mDNSResponder"))');
    const last = lines.filter(Boolean).at(-1) as string;
    expect(last.startsWith('(deny network-bind network-outbound')).toBe(true);
    expect(last).toContain('"/var/run/docker.sock"');
    expect(last).toContain(JSON.stringify(join(w.home, '.docker')));
    expect(p).not.toContain('(subpath "/tmp")');
  });

  it('a check (network none) gets loopback only and no resolver', () => {
    const w = world();
    const p = macScopedProfile(macRunProfileInput(spec(w, 'none')));
    expect(p).toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(p).not.toContain('"*:*"');
    expect(p).not.toContain('mDNSResponder');
  });

  it('seatbeltCommand writes the profile once, named by its content, 0600, under the given folder', () => {
    const w = world();
    const s = spec(w);
    const dir = join(w.root, 'run-boxes');
    const a = seatbeltCommand(s, ['true'], dir);
    const b = seatbeltCommand(s, ['false'], dir);
    expect(a.cmd).toBe(SANDBOX_EXEC);
    expect(a.profileFile).toBe(b.profileFile);
    expect(a.profileFile.startsWith(`${dir}/run-`)).toBe(true);
    expect(a.args).toEqual(['-f', a.profileFile, 'true']);
  });
});

describe('T5b: the existing profiles are unchanged', () => {
  const base = {
    mounts: [{ kind: 'bind' as const, dest: '/w' }],
    hiddenReads: ['/r'],
    home: '/h',
  };
  it('a proxy profile is byte-identical to the text before the run network existed', () => {
    expect(macScopedProfile({ ...base, proxyPort: 4100, ipcSocket: '/s.sock' })).toBe(
      [
        '(version 1)',
        '(deny default)',
        '(allow process-fork)',
        '(allow process-exec (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library/Apple") (subpath "/Library/Developer/CommandLineTools") (subpath "/w"))',
        '(allow sysctl-read)',
        '(allow signal (target same-sandbox))',
        '(allow process-info* (target same-sandbox))',
        '(allow file-read*)',
        '(deny file-read* (subpath "/r") (subpath "/h/.claude") (literal "/h/.claude.json") (subpath "/h/Library/Keychains"))',
        '(allow file-read* (subpath "/w"))',
        '(allow file-write* (subpath "/w"))',
        '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper"))',
        '(deny file-write* (subpath "/h/Library/LaunchAgents"))',
        '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.FSEvents") (global-name "com.apple.logd") (global-name "com.apple.diagnosticd"))',
        '(allow network-outbound (remote ip "localhost:4100"))',
        '(allow network-outbound (literal "/s.sock"))',
        '',
      ].join('\n'),
    );
  });
  it('every scoped profile reads the metadata of the folders above a shown path inside a hidden one, literal only', () => {
    const p = macScopedProfile({
      mounts: [
        { kind: 'bind', dest: '/r/worktrees/a' },
        { kind: 'bind', dest: '/r/cache' },
      ],
      hiddenReads: ['/r'],
      home: '/h',
      proxyPort: 4100,
    });
    const lines = p.split('\n');
    const open = lines.indexOf('(allow file-read* (subpath "/r/worktrees/a") (subpath "/r/cache"))');
    expect(open).toBeGreaterThan(0);
    expect(lines[open + 1]).toBe('(allow file-read-metadata (literal "/r") (literal "/r/worktrees"))');
    // no subpath: the runner root's other entries stay unreadable, even their metadata
    expect(p).not.toMatch(/file-read-metadata \(subpath "\/r/);
    // no exec change without execAnywhere
    expect(p).not.toContain('(allow process-exec (subpath "/r/worktrees/a")');
  });
  it('hiddenParentsOf: only parents in a hidden path, parents first, no duplicates, no partial-name match', () => {
    expect(hiddenParentsOf(['/r/w/a', '/r/w/b', '/rx/c', '/o/d'], ['/r', '/rx/c'])).toEqual(['/r', '/r/w']);
    expect(hiddenParentsOf(['/h/.claude/x/y'], ['/h/.claude'])).toEqual(['/h/.claude', '/h/.claude/x']);
    expect(hiddenParentsOf(['/a/b'], [])).toEqual([]);
  });
  it('execAnywhere: the shown paths start programs again after the hidden exec deny; masks never do', () => {
    const p = macScopedProfile({
      mounts: [
        { kind: 'bind', dest: '/r/worktrees/a' },
        { kind: 'ro-null', dest: '/r/worktrees/a/.env' },
        { kind: 'tmpfs', dest: '/r/worktrees/a/secrets' },
      ],
      hiddenReads: ['/r'],
      home: '/h',
      execAnywhere: true,
      network: { ip: 'host', unixSocketDirs: [], deniedSockets: [] },
    });
    const lines = p.split('\n');
    const deny = lines.findIndex((l) => l.startsWith('(deny process-exec (subpath "/r")'));
    expect(lines[deny - 1]).toBe('(allow process-exec)');
    expect(lines[deny + 1]).toBe('(allow process-exec (subpath "/r/worktrees/a"))');
    expect(lines[deny + 2]).toBe(
      '(deny process-exec (literal "/r/worktrees/a/.env") (subpath "/r/worktrees/a/secrets"))',
    );
  });
  it('fails closed with both network rules or with none', () => {
    expect(() =>
      macScopedProfile({
        ...base,
        proxyPort: 1,
        network: { ip: 'host', unixSocketDirs: [], deniedSockets: [] },
      }),
    ).toThrow(/exactly one/);
    expect(() => macScopedProfile(base)).toThrow(/exactly one/);
  });
});

describe('T6: checks on macOS', () => {
  it('loopback profile, no forwards, network none, the honest warning once (no bubblewrap), checks not isolated', async () => {
    const w = world();
    const warns: string[] = [];
    const mgr = manager(w, seatbeltOk(), { warns });
    const o = {
      key: 'units',
      worktree: w.src,
      argv: ['pnpm', 'test'],
      network: 'none' as const,
      services: [{ name: 'db', host: '127.0.0.1', port: 5433 }],
    };
    const l = await mgr.checkLaunch(o);
    await mgr.checkLaunch(o);
    expect(l.network).toBe('none');
    expect(l.forwards).toBeUndefined();
    expect(profileOf(l.args)).toContain('(remote ip "localhost:*")');
    expect(warns).toEqual([MAC_CHECK_NETWORK_WARNING]);
    expect(MAC_CHECK_NETWORK_WARNING).not.toMatch(NO_LINUX_WORDS);
    expect(await mgr.checksIsolated()).toBe(false);
    const real = realpathSync(l.tmp);
    expect(l.env.HOME).toBe(join(real, 'home'));
    expect(l.env.TMPDIR).toBe(join(real, 'tmp'));
    expect(l.env.pnpm_config_offline).toBe('true');
  });

  it('a unit run gets a private test root outside TMPDIR, writable in the profile', async () => {
    const w = world();
    const l = await manager(w, seatbeltOk()).checkLaunch({
      key: 'suite',
      worktree: w.src,
      argv: ['pnpm', 'test'],
      network: 'host',
      testRoot: true,
    });
    const root = join(realpathSync(l.tmp), 'test-root');
    expect(l.testRoot).toBe(root);
    expect(l.env.AOM_TEST_TMP).toBe(root);
    expect(l.env.TMPDIR).not.toBe(root);
    expect(profileOf(l.args)).toContain(`(allow file-write* (subpath ${JSON.stringify(root)}))`);
  });
});

describe('T7: toolchains installed while the runner runs are on the next launch PATH', () => {
  it('a folder added to pathDirs after the first launch leads the PATH of the second, no restart', async () => {
    const w = world();
    const dirs: string[] = [];
    const mgr = manager(w, seatbeltOk(), { pathDirs: dirs });
    const env = runEnv(w);
    const first = await priv(mgr).launch(env, ['node', '--version'], {}, { docker: false });
    const bin = join(w.home, '.local', 'share', 'guildwise', 'toolchains', 'bin');
    expect(first.env.PATH?.split(':')).not.toContain(bin);
    dirs.push(bin); // the install registers the folder
    const second = await priv(mgr).launch(env, ['node', '--version'], {}, { docker: false });
    expect(second.env.PATH?.split(':')[0]).toBe(bin);
    // and the profile lets programs start from there (execAnywhere; the folder is not hidden)
    const p = profileOf(second.args);
    expect(p).toContain('(allow process-exec)');
    expect(p).not.toContain(JSON.stringify(bin));
  });

  it('the registry lists the Guildwise toolchain bin folder on the next resolve once the install made it, same registry', () => {
    const w = world();
    const registry = new ToolchainRegistry(
      join(w.root, 'toolchains.json'),
      w.root,
      () => ({ toolchainPaths: [] }),
      w.home,
      'darwin',
      { env: {}, systemRoots: [] },
    );
    const bin = join(w.home, '.local', 'share', 'guildwise', 'toolchains', 'bin');
    expect(registry.resolve().pathDirs).not.toContain(bin);
    mkdirSync(bin, { recursive: true }); // the install puts node and npm here
    writeFileSync(join(bin, 'node'), '#!/bin/sh\n', { mode: 0o755 });
    expect(registry.resolve().pathDirs).toContain(bin);
  });
});

describe('T8: "could not start" reaches the run page and the DevOps engineer', () => {
  it('the replay reason and the step answer name the reason, not only the exit code', async () => {
    const w = world();
    const mgr = manager(w, seatbeltMissing());
    const step = stepOf(w, ['npm', 'install']);
    await priv(mgr).runStep(runEnv(w), step, w.src, {});
    expect(stepFailure(step)).toMatch(/^could not start: the private space for services \(macOS Seatbelt\)/);
    expect(stepFailure(step)).not.toMatch(NO_LINUX_WORDS);
    // a step that started and failed keeps today's wording
    expect(stepFailure({ ...step, startError: undefined, exitCode: 2 })).toBe('exit 2');
  });

  it('a service that cannot start records "could not start: <reason>"', async () => {
    const w = world();
    const mgr = manager(w, seatbeltMissing());
    const env = runEnv(w) as unknown as Record<string, unknown>;
    const svc = {
      def: { name: 'web', cmd: ['node', 'x.js'], cwd: '.', docker: false, env: {} },
      ports: [],
      state: 'starting',
    } as unknown as Record<string, unknown>;
    (env.services as unknown[]).push(svc);
    const m = mgr as unknown as {
      spawnService(e: unknown, s: unknown, src: unknown): Promise<void>;
      serviceEnv: unknown;
      watch: unknown;
    };
    m.serviceEnv = () => ({});
    m.watch = () => {};
    mkdirSync(join(w.root, 'runs', 'abcdef0123456789'), { recursive: true });
    await m.spawnService(env, svc, { path: w.src });
    expect(svc.state).toBe('failed');
    expect(String(svc.lastError)).toMatch(
      /^could not start: the private space for services \(macOS Seatbelt\)/,
    );
    expect(String(svc.lastError)).not.toMatch(NO_LINUX_WORDS);
  });
});

describe('T9: CI on macOS', () => {
  it('ciNoSandboxText: Linux unchanged, macOS names the launcher reason and never bubblewrap', () => {
    expect(ciNoSandboxText('linux', 'x')).toBe(CI_NO_SANDBOX);
    const mac = ciNoSandboxText(
      'darwin',
      'the private space for services (macOS Seatbelt) cannot start on this computer',
    );
    expect(mac).toContain('macOS Seatbelt');
    expect(mac).toContain('Nothing ran on the host');
    expect(mac).not.toMatch(NO_LINUX_WORDS);
  });

  it('a darwin CI run without a box is an error with the macOS reason, nothing checked out', async () => {
    const launcher = seatbeltMissing();
    const exec = new CiExecutor({
      root: tmp('mrb-ci-'),
      logsDir: tmp('mrb-cilog-'),
      vaults: {} as never,
      findRepo: async () => undefined,
      launcher,
      platform: 'darwin',
      checkLaunch: async () => {
        throw new Error('not reached');
      },
      secretsFor: () => ({ env: {}, report: [] }) as never,
      servicesUp: async () => ({}) as never,
      maxConcurrent: 1,
    } as unknown as ConstructorParameters<typeof CiExecutor>[0]);
    const r = await exec.run({
      runId: '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11',
      projectId: 'p',
      repo: { id: 'r', name: 'web', remoteUrlNormalized: 'github.com/acme/web', workingBranch: 'main' },
      commit: 'a'.repeat(40),
      vault: { vaultId: 'v1', storage: 'local', folder: 'projects/acme' },
      vaultCommit: null,
      path: 'ci/acme__web.yml',
      sha256: 'f'.repeat(64),
      grants: [],
    } as never);
    expect(r.outcome).toBe('error');
    expect(r.error).toContain('macOS Seatbelt');
    expect(r.error).not.toMatch(NO_LINUX_WORDS);
  });
});

describe('probeMacRunBox (test hooks)', () => {
  const yes = () => true;
  it('not macOS, missing, rejected profile, escaping write, ok', () => {
    expect(probeMacRunBox('linux').ok).toBe(false);
    expect(probeMacRunBox('darwin', undefined, () => false)).toEqual({
      ok: false,
      reason: 'sandbox-exec is missing (macOS only)',
    });
    let profile = '';
    const rejected = probeMacRunBox(
      'darwin',
      (_b, args) => {
        profile = readFileSync(args[1] as string, 'utf8');
        return { status: 65, stderr: 'sandbox-exec: syntax error\n' };
      },
      yes,
    );
    expect(rejected).toEqual({
      ok: false,
      reason: 'the Seatbelt profile was rejected: sandbox-exec: syntax error',
    });
    // the probe runs the run profile: programs anywhere, the run network
    expect(profile).toContain('(allow process-exec)');
    expect(profile).toContain('(remote ip "localhost:*")');
    expect(probeMacRunBox('darwin', () => ({ status: 1, stderr: '' }), yes).reason).toMatch(
      /does not keep writes inside/,
    );
    expect(probeMacRunBox('darwin', () => ({ status: 0, stderr: '' }), yes).ok).toBe(true);
  });
});
