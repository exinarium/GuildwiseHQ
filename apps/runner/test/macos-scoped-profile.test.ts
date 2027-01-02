import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  launchMacScopedBox,
  probeMacScopedBox,
  realOrSelf,
  resetMacScopedProbe,
  resolvedMounts,
  SANDBOX_EXEC,
} from '../src/box/macos-launch.ts';
import { MACH_NEVER, macDevopsProfile, macScopedProfile } from '../src/box/macos-profile.ts';
import { harnessMounts } from '../src/sandbox/harness-sandbox.ts';
import { writeScopeFor } from '../src/sandbox/write-scope.ts';
import { homeTemp } from './bin-home.ts';

/** Unix socket listeners are refused inside some command sandboxes: the launch test starts the egress proxy on one. */
const canListenUnix = await new Promise<boolean>((resolve) => {
  const s = createServer();
  s.once('error', () => resolve(false));
  s.listen(join(realpathSync(homeTemp('msp-sock-')), 'p.sock'), () => s.close(() => resolve(true)));
});

/** A real card worktree (linked, so it has protected git paths) with a sample scope: two folders and a glob. */
function world() {
  const t = realpathSync(homeTemp('msp-'));
  const main = join(t, 'repo');
  mkdirSync(main);
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'ignore' });
  git(main, 'init', '-q');
  git(main, 'config', 'user.email', 'a@b.c');
  git(main, 'config', 'user.name', 'a');
  for (const [p, c] of [
    ['README.md', 'r'],
    ['src/a.ts', 'x'],
    ['docs/guide.md', 'g'],
    ['notes/n.txt', 'n'],
  ] as const) {
    mkdirSync(join(main, p, '..'), { recursive: true });
    writeFileSync(join(main, p), c);
  }
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'i');
  const wt = join(t, 'wt');
  git(main, 'worktree', 'add', '-q', wt);
  const s = writeScopeFor(wt, ['docs/**', 'notes/**', '*.md']);
  if (!s.ok) throw new Error(s.reason);
  for (const d of ['home', 'tmp', 'scratch', 'cfg']) mkdirSync(join(t, d));
  const plan = {
    cwd: wt,
    readOnlyCwd: false,
    writeScope: s.scope,
    home: join(t, 'home'),
    scratch: join(t, 'scratch'),
    tmp: join(t, 'tmp'),
    writable: [join(t, 'cfg')],
    readonly: [],
    readDirs: [],
    gitDirs: [join(main, '.git')],
    mayCommit: true,
  };
  return { t, wt, main, plan, mounts: harnessMounts(plan) };
}

const lines = (p: string) => p.trim().split('\n');
const indexOf = (ls: string[], s: string) => ls.findIndex((l) => l === s);

describe('macScopedProfile: the Seatbelt profile of a path-limited session', () => {
  it('reads everywhere, writes only the scope and the runtime paths, protected git paths denied after their parents', () => {
    const w = world();
    const { mounts, fileDests } = resolvedMounts(w.mounts);
    const p = macScopedProfile({
      mounts,
      fileDests,
      hiddenReads: ['/runner/data', '/Users/o/.ssh'],
      home: '/Users/o',
      proxyPort: 4321,
      ipcSocket: '/runner/data/ipc.sock',
    });
    const ls = lines(p);
    expect(ls.slice(0, 2)).toEqual(['(version 1)', '(deny default)']);
    // reads: everything, minus the hidden paths, then the plan's own paths re-opened
    const allowRead = indexOf(ls, '(allow file-read*)');
    const denyRead = ls.findIndex((l) => l.startsWith('(deny file-read* (subpath "/runner/data")'));
    expect(allowRead).toBeGreaterThan(0);
    expect(denyRead).toBeGreaterThan(allowRead);
    expect(ls[denyRead]).toContain('(subpath "/Users/o/.ssh")');
    expect(ls[denyRead]).toContain('(subpath "/Users/o/.claude")');
    expect(ls[denyRead]).toContain('(subpath "/Users/o/Library/Keychains")');
    const reopen = ls.findIndex((l, i) => i > denyRead && l.startsWith('(allow file-read* '));
    expect(ls[reopen]).toContain(`(subpath ${JSON.stringify(w.wt)})`);

    // writes: the working folder denied, the scope folders and files allowed after it
    const write = (verb: 'allow' | 'deny', target: string) => indexOf(ls, `(${verb} file-write* ${target})`);
    const sub = (p: string) => `(subpath ${JSON.stringify(p)})`;
    const litf = (p: string) => `(literal ${JSON.stringify(p)})`;
    const cwdDeny = write('deny', sub(w.wt));
    expect(cwdDeny).toBeGreaterThan(reopen);
    expect(write('allow', sub(w.wt))).toBe(-1);
    for (const d of [join(w.wt, 'docs'), join(w.wt, 'notes')])
      expect(write('allow', sub(d))).toBeGreaterThan(cwdDeny);
    // a glob-derived file of the scope is allowed as that file only
    expect(write('allow', litf(join(w.wt, 'README.md')))).toBeGreaterThan(cwdDeny);
    // a file outside the scope is never named writable
    expect(p).not.toContain(join(w.wt, 'src'));
    // the runtime's own paths: home, temp, scratch, the config dir
    for (const d of ['home', 'tmp', 'scratch', 'cfg'])
      expect(write('allow', sub(join(w.t, d)))).toBeGreaterThan(0);
    // the protected git paths: the worktree's `.git` file and the admin folder's config are denied AFTER the allows over them
    const dotGit = write('deny', litf(join(w.wt, '.git')));
    expect(dotGit).toBeGreaterThan(cwdDeny);
    const admin = join(w.main, '.git', 'worktrees', 'wt');
    const adminAllow = write('allow', sub(admin));
    expect(adminAllow).toBeGreaterThan(0);
    const adminConfig = ls.findIndex(
      (l) => l.startsWith('(deny file-write* ') && l.includes(JSON.stringify(join(admin, 'commondir'))),
    );
    expect(adminConfig).toBeGreaterThan(adminAllow);
    // the main repository's .git: read-only, its objects/refs/logs writable after it (the role commits)
    const common = write('deny', sub(join(w.main, '.git')));
    expect(write('allow', sub(join(w.main, '.git', 'objects')))).toBeGreaterThan(common);
    // nothing else is writable: no shared /tmp, no folder that is not a mount
    const allows = ls.filter((l) => l.startsWith('(allow file-write*'));
    for (const l of allows) {
      expect(l).not.toMatch(/"\/(private\/)?tmp"/);
      expect(l).not.toContain('"/Users/o"');
    }
    expect(allows.at(-1)).toBe(
      '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper"))',
    );
    expect(ls).toContain('(deny file-write* (subpath "/Users/o/Library/LaunchAgents"))');
    // network: the proxy's loopback port and the IPC socket only; no inbound, no bind
    expect(ls.filter((l) => l.includes('network'))).toEqual([
      '(allow network-outbound (remote ip "localhost:4321"))',
      '(allow network-outbound (literal "/runner/data/ipc.sock"))',
    ]);
    // processes: within the box; the mach services that start jobs, open apps or reach the keychain never allowed
    expect(ls).toContain('(allow signal (target same-sandbox))');
    for (const n of MACH_NEVER) expect(p).not.toContain(JSON.stringify(n));
    expect(p).not.toMatch(/\(allow default\)|\(allow file-write\*\)|\(allow network\*/);
  });

  it('masks of reference repositories: denied for reads and writes', () => {
    const p = macScopedProfile({
      mounts: [
        { kind: 'ro-bind', src: '/r', dest: '/r' },
        { kind: 'ro-null', dest: '/r/.env' },
        { kind: 'tmpfs', dest: '/r/secrets' },
      ],
      hiddenReads: [],
      home: '/Users/o',
      proxyPort: 1,
    });
    const ls = lines(p);
    expect(ls).toContain('(deny file-read* (literal "/r/.env") (subpath "/r/secrets"))');
    expect(ls).toContain('(deny file-write* (literal "/r/.env"))');
    expect(ls).toContain('(deny file-write* (subpath "/r/secrets"))');
    expect(ls.indexOf('(deny file-read* (literal "/r/.env") (subpath "/r/secrets"))')).toBeGreaterThan(
      ls.indexOf('(allow file-read* (subpath "/r"))'),
    );
  });

  it('the DevOps profile is unchanged', () => {
    const p = macDevopsProfile({
      level: 'inner',
      home: '/Users/o',
      readPaths: ['/a'],
      writePaths: ['/b'],
      proxyPort: 9,
    });
    expect(p).toContain('(allow file-write* (subpath "/b") (literal "/dev/null") (literal "/dev/tty"))');
    expect(p).toContain('(allow process-exec (subpath "/usr") (subpath "/bin") (subpath "/sbin"))');
  });

  it('the launcher resolves every dest to its real path (links such as /tmp -> /private/tmp)', () => {
    const t = realpathSync(homeTemp('msl-'));
    mkdirSync(join(t, 'real'));
    symlinkSync(join(t, 'real'), join(t, 'link'));
    const r = resolvedMounts([{ kind: 'bind', src: join(t, 'link'), dest: join(t, 'link') }]);
    expect(r.mounts[0]?.dest).toBe(join(t, 'real'));
    expect(realOrSelf(join(t, 'missing'))).toBe(join(t, 'missing'));
  });
});

describe('probeMacScopedBox: fail closed', () => {
  it('not macOS, no sandbox-exec, a rejected profile, a write that escapes: not ok, with the cause', () => {
    expect(probeMacScopedBox('linux')).toEqual({ ok: false, reason: 'the Seatbelt box runs on macOS only' });
    expect(probeMacScopedBox('darwin', Date.now, undefined, () => false)).toEqual({
      ok: false,
      reason: 'sandbox-exec is missing (macOS only)',
    });
    const rejected = probeMacScopedBox(
      'darwin',
      Date.now,
      () => ({ status: 65, stderr: 'sandbox-exec: syntax error\nmore' }),
      () => true,
    );
    expect(rejected).toEqual({
      ok: false,
      reason: 'the Seatbelt profile was rejected: sandbox-exec: syntax error',
    });
    const escaped = probeMacScopedBox(
      'darwin',
      Date.now,
      () => ({ status: 1, stderr: '' }),
      () => true,
    );
    expect(escaped.ok).toBe(false);
    expect(escaped.reason).toMatch(/does not keep writes inside the allowed paths \(exit 1\)/);
  });

  it('ok when inside works and outside fails; the profile it runs is the generator output with a one-folder scope', () => {
    const calls: Array<{ bin: string; args: string[]; cwd: string; profile: string }> = [];
    const r = probeMacScopedBox(
      'darwin',
      Date.now,
      (bin, args, cwd) => {
        calls.push({ bin, args, cwd, profile: readFileSync(args[1] as string, 'utf8') });
        return { status: 0, stderr: '' };
      },
      () => true,
    );
    expect(r).toEqual({ ok: true, reason: 'Seatbelt box (sandbox-exec) with a write scope' });
    const c = calls[0];
    expect(c?.bin).toBe(SANDBOX_EXEC);
    expect(c?.args.slice(2)).toEqual(['/bin/sh', '-c', 'touch in/x && ! touch out/y 2>/dev/null']);
    expect(c?.profile).toContain(`(deny file-write* (subpath ${JSON.stringify(c?.cwd)}))`);
    expect(c?.profile).toContain(
      `(allow file-write* (subpath ${JSON.stringify(join(c?.cwd as string, 'in'))}))`,
    );
    resetMacScopedProbe();
  });
});

describe('launchMacScopedBox: fail closed', () => {
  const base = {
    cliHosts: [],
    hiddenReads: [],
    home: '/Users/o',
    cmd: () => ({ bin: '/bin/true', args: [], env: {} }),
  };
  it('refuses without sandbox-exec, without a write scope, and with anything hidden from the shell', async () => {
    const w = world();
    await expect(
      launchMacScopedBox({ ...base, sandbox: w.plan, missing: () => 'sandbox-exec is missing (macOS only)' }),
    ).rejects.toThrow(/^runtime_role_refused: path-limited edit cannot be enforced.*sandbox-exec is missing/);
    const { writeScope: _, ...noScope } = w.plan;
    await expect(launchMacScopedBox({ ...base, sandbox: noScope, missing: () => null })).rejects.toThrow(
      /path-limited sessions only/,
    );
    for (const extra of [
      { hiddenFromShell: ['/k.json'] },
      { unsetForShell: ['AWS_SECRET_ACCESS_KEY'] },
      { aomOnlyShell: true as const },
      { replaceShell: true },
    ])
      await expect(
        launchMacScopedBox({ ...base, ...extra, sandbox: w.plan, missing: () => null }),
      ).rejects.toThrow(/credential cannot be kept from the agent's commands in the macOS sandbox/);
  });

  it.skipIf(!canListenUnix)(
    'writes the profile and wraps the command in sandbox-exec, the command built on the bridge port',
    async () => {
      const w = world();
      let seen = 0;
      const l = await launchMacScopedBox({
        ...base,
        sandbox: w.plan,
        missing: () => null,
        cmd: (port) => {
          seen = port;
          return { bin: '/bin/echo', args: ['hi'], env: { A: `http://127.0.0.1:${port}/x` } };
        },
      });
      try {
        expect(l.command.bin).toBe(SANDBOX_EXEC);
        expect(l.command.args[0]).toBe('-f');
        expect(l.command.args.slice(2)).toEqual(['/bin/echo', 'hi']);
        expect(seen).toBeGreaterThan(0);
        expect(l.command.env.A).toBe(`http://127.0.0.1:${seen}/x`);
        expect(l.command.env.HTTPS_PROXY).toBe(`http://127.0.0.1:${seen}`);
        const profile = readFileSync(l.command.args[1] as string, 'utf8') as string;
        expect(profile).toContain(`(allow network-outbound (remote ip "localhost:${seen}"))`);
        expect(profile).toContain(`(deny file-write* (subpath ${JSON.stringify(w.wt)}))`);
      } finally {
        await l.cleanup();
      }
    },
  );
});

/** GWP-658: an organization vault with the card's own project `a`, another project `b`, shared folders and a `.git`. */
function scopedVault(t: string) {
  const dir = join(t, 'vault');
  for (const d of ['projects/a', 'projects/b', 'org', '.git']) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, 'projects', 'a', 'PROJECT.md'), 'OWN-A');
  writeFileSync(join(dir, 'projects', 'b', 'notes.md'), 'SECRET-B');
  writeFileSync(join(dir, 'org', 'x.md'), 'SHARED-ORG');
  writeFileSync(join(dir, '.git', 'HEAD'), 'GIT-HEAD');
  return { dir, v: { dir, keep: join(dir, 'projects', 'a') } };
}

describe('GWP-658: a card shift in the Seatbelt box reads its own part of the organization vault only', () => {
  const sub = (p: string) => `(subpath ${JSON.stringify(p)})`;
  it('the profile denies reading projects/b and the vault .git after the vault is opened; projects/a and org stay', () => {
    const w = world();
    const { dir, v } = scopedVault(w.t);
    const { mounts, fileDests } = resolvedMounts(
      harnessMounts({ ...w.plan, readDirs: [dir], scopedVaults: [v] }),
    );
    const ls = lines(
      macScopedProfile({ mounts, fileDests, hiddenReads: [], home: '/Users/o', proxyPort: 1 }),
    );
    const open = ls.findIndex((l) => l.startsWith('(allow file-read* ') && l.includes(sub(dir)));
    const deny = ls.findIndex(
      (l) => l.startsWith('(deny file-read* ') && l.includes(sub(join(dir, 'projects', 'b'))),
    );
    expect(open).toBeGreaterThan(0);
    expect(deny).toBeGreaterThan(open);
    expect(ls[deny]).toContain(sub(join(dir, '.git')));
    for (const p of ['projects/a', 'org'])
      expect(ls.some((l) => l.startsWith('(deny file-read* ') && l.includes(sub(join(dir, p))))).toBe(false);
    // without scopedVaults nothing in the vault is denied
    const plain = resolvedMounts(harnessMounts({ ...w.plan, readDirs: [dir] }));
    const pls = macScopedProfile({ ...plain, hiddenReads: [], home: '/Users/o', proxyPort: 1 });
    expect(pls).not.toContain(sub(join(dir, 'projects', 'b')));
    expect(pls).not.toContain(sub(join(dir, '.git')));
  });

  it.skipIf(!canListenUnix)('launchMacScopedBox writes those denies into the profile it runs', async () => {
    const w = world();
    const { dir, v } = scopedVault(w.t);
    const l = await launchMacScopedBox({
      cliHosts: [],
      hiddenReads: [],
      home: '/Users/o',
      cmd: () => ({ bin: '/bin/true', args: [], env: {} }),
      sandbox: { ...w.plan, readDirs: [dir], scopedVaults: [v] },
      missing: () => null,
    });
    try {
      const profile = readFileSync(l.command.args[1] as string, 'utf8');
      const deny =
        lines(profile).find(
          (x) => x.startsWith('(deny file-read* ') && x.includes(sub(join(dir, 'projects', 'b'))),
        ) ?? '';
      expect(deny).toContain(sub(join(dir, '.git')));
      for (const p of ['projects/a', 'org'])
        expect(
          lines(profile).some((x) => x.startsWith('(deny file-read* ') && x.includes(sub(join(dir, p)))),
        ).toBe(false);
    } finally {
      await l.cleanup();
    }
  });

  it.skipIf(process.platform !== 'darwin')(
    'real sandbox-exec: projects/b and .git unreadable, projects/a and org readable',
    () => {
      const w = world();
      const { dir, v } = scopedVault(w.t);
      const { mounts, fileDests } = resolvedMounts(
        harnessMounts({ ...w.plan, readDirs: [dir], scopedVaults: [v] }),
      );
      const profile = macScopedProfile({
        mounts,
        fileDests,
        hiddenReads: [],
        home: '/Users/o',
        proxyPort: 1,
      });
      const read = (p: string) =>
        spawnSync(SANDBOX_EXEC, ['-p', profile, '/bin/cat', p], { encoding: 'utf8' }).stdout ?? '';
      expect(read(join(dir, 'projects', 'b', 'notes.md'))).not.toContain('SECRET-B');
      expect(read(join(dir, '.git', 'HEAD'))).not.toContain('GIT-HEAD');
      expect(read(join(dir, 'projects', 'a', 'PROJECT.md'))).toContain('OWN-A');
      expect(read(join(dir, 'org', 'x.md'))).toContain('SHARED-ORG');
    },
  );
});
