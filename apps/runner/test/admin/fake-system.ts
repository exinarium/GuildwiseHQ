import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
// biome-ignore lint/suspicious/noExplicitAny: the root tool is plain CommonJS (it may not import the runner tree)
export const admin: any = require('../../admin/guildwise-admin.cjs');
export const ADMIN_FILE = join(import.meta.dirname, '../../admin/guildwise-admin.cjs');

export interface FakeUser {
  name: string;
  uid: number;
  gid: number;
  home: string;
  groups?: string[];
}

export interface Call {
  cmd: string;
  args: string[];
  input?: string;
}

type Result = { code: number; stdout: string; stderr: string };

/** A process of the pretend machine, as `pgrep`, `pkill` and `ps` see it. */
export interface FakeProc {
  pid: number;
  uid: number;
  /** the program path (what `ps -o comm=` shows) */
  comm: string;
  /** the arguments (only a `command=`/`args=` listing shows them) */
  args?: string;
  /** 'stops' (default): gone after a kill; 'returns': back with a new pid after each kill; 'stays': ignores kills */
  mode?: 'stops' | 'returns' | 'stays';
}

/**
 * A pretend machine for the root tool: system paths live under a temp `root`, users and groups are a table, commands are
 * recorded (and answered by `handle`), chown is a no-op. Nothing needs real root, real users or real system files.
 */
export function fakeSystem(
  opts: {
    platform?: 'linux' | 'darwin';
    users?: FakeUser[];
    groups?: Record<string, number>;
    env?: Record<string, string>;
    handle?: (c: Call, sys: FakeSys) => Result | undefined;
    alive?: number[];
    answers?: string[];
    git?: string;
    /** the processes above guildwise-admin (uninstall refuses one of a runner user) */
    ancestors?: { pid: number; uid: number }[];
    /** whether stdin is a terminal (uninstall asks to type its confirmation there) */
    tty?: boolean;
    /** the process table (empty by default: `pgrep` finds nothing) */
    procs?: FakeProc[];
  } = {},
) {
  const procs: FakeProc[] = opts.procs ?? [];
  const root = mkdtempSync(join(tmpdir(), 'gw-admin-'));
  const users = new Map((opts.users ?? []).map((u) => [u.name, { groups: [], ...u }]));
  const groups = new Map(Object.entries(opts.groups ?? {}));
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const answers = [...(opts.answers ?? [])];
  const ok = (stdout = ''): Result => ({ code: 0, stdout, stderr: '' });
  const sys: FakeSys = {
    platform: opts.platform ?? 'linux',
    root,
    execPath: admin.NODE_PATH,
    uid: () => 0,
    env: opts.env ?? { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
    now: () => new Date(),
    dryRun: false,
    ownerAliases: [process.getuid?.() ?? 0],
    rootUid: process.getuid?.() ?? 0,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    chown: () => {},
    fchown: () => {},
    pidAlive: (pid: number) => (opts.alive ?? []).includes(pid),
    ask: async () => answers.shift() ?? 'y',
    ancestors: () => opts.ancestors ?? [{ pid: 1, uid: 0 }],
    isTTY: () => opts.tty ?? true,
    sleep: () => {},
    run(cmd: string, args: string[], o: { input?: string } = {}) {
      const c: Call = { cmd, args, ...(o.input !== undefined ? { input: o.input } : {}) };
      calls.push(c);
      const custom = opts.handle?.(c, sys);
      if (custom) return custom;
      if (cmd === 'getent' && args[0] === 'passwd' && args.length === 1)
        return ok(
          [...users.values()]
            .map((u) => `${u.name}:x:${u.uid}:${u.gid}::${u.home}:/usr/sbin/nologin\n`)
            .join(''),
        );
      if (cmd === 'getent' && args[0] === 'passwd') {
        const u = users.get(args[1] as string);
        return u
          ? ok(`${u.name}:x:${u.uid}:${u.gid}::${u.home}:/usr/sbin/nologin\n`)
          : { code: 2, stdout: '', stderr: '' };
      }
      if (cmd === 'getent' && args[0] === 'group') {
        const g = groups.get(args[1] as string);
        return g === undefined ? { code: 2, stdout: '', stderr: '' } : ok(`${args[1]}:x:${g}:\n`);
      }
      // macOS directory service: users and groups of the same tables
      if (cmd === 'dscl' && args[1] === '-list' && args[2] === '/Users')
        return ok(
          [...users.values()].map((u) => (args[3] ? `${u.name} ${u.uid}\n` : `${u.name}\n`)).join(''),
        );
      if (cmd === 'dscl' && args[1] === '-read' && String(args[2]).startsWith('/Users/')) {
        const u = users.get(String(args[2]).slice('/Users/'.length));
        return u
          ? ok(`UniqueID: ${u.uid}\nPrimaryGroupID: ${u.gid}\nNFSHomeDirectory: ${u.home}\n`)
          : { code: 56, stdout: '', stderr: 'not found' };
      }
      if (cmd === 'dscl' && args[1] === '-read' && String(args[2]).startsWith('/Groups/')) {
        const g = groups.get(String(args[2]).slice('/Groups/'.length));
        return g === undefined ? { code: 56, stdout: '', stderr: '' } : ok(`PrimaryGroupID: ${g}\n`);
      }
      if (cmd === 'dscl' && args[1] === '-create' && String(args[2]).startsWith('/Users/')) {
        const name = String(args[2]).slice('/Users/'.length);
        const u = users.get(name) ?? { name, uid: -1, gid: -1, home: '', groups: [] };
        if (args[3] === 'UniqueID') u.uid = Number(args[4]);
        if (args[3] === 'PrimaryGroupID') u.gid = Number(args[4]);
        if (args[3] === 'NFSHomeDirectory') u.home = args[4] as string;
        users.set(name, u);
        return ok();
      }
      if (cmd === 'dscl' && args[1] === '-delete' && String(args[2]).startsWith('/Users/')) {
        users.delete(String(args[2]).slice('/Users/'.length));
        return ok();
      }
      if (cmd === 'dseditgroup' && args[1] === 'create') {
        groups.set(args[args.length - 1] as string, 985);
        return ok();
      }
      if ((cmd === 'dseditgroup' && args[1] === 'delete') || cmd === 'groupdel') {
        const g = args[args.length - 1] as string;
        if (!groups.has(g)) return { code: 6, stdout: '', stderr: `group ${g} does not exist` };
        groups.delete(g);
        return ok();
      }
      if (cmd === 'userdel') {
        users.delete(args[args.length - 1] as string);
        return ok();
      }
      // `pgrep -u <name|uid>` and `pkill -KILL -u <name|uid>` on the process table
      const uidOf = (who: string) => (/^\d+$/.test(who) ? Number(who) : (users.get(who)?.uid ?? Number.NaN));
      if (cmd === 'pgrep') {
        const i = args.indexOf('-u');
        const uid = i >= 0 ? uidOf(args[i + 1] as string) : Number.NaN;
        const pids = procs.filter((p) => p.uid === uid).map((p) => p.pid);
        return pids.length ? ok(pids.map((p) => `${p}\n`).join('')) : { code: 1, stdout: '', stderr: '' };
      }
      if (cmd === 'pkill') {
        const i = args.indexOf('-u');
        const uid = i >= 0 ? uidOf(args[i + 1] as string) : Number.NaN;
        const hit = procs.filter((p) => p.uid === uid);
        for (const p of hit) {
          const mode = p.mode ?? 'stops';
          if (mode === 'stops') procs.splice(procs.indexOf(p), 1);
          else if (mode === 'returns') p.pid += 1000;
        }
        return hit.length ? ok() : { code: 1, stdout: '', stderr: '' };
      }
      // `ps ... -o <cols>`: one line per process, `command=`/`args=` with the arguments
      if (cmd === 'ps') {
        const cols = String(args[args.indexOf('-o') + 1] ?? '')
          .split(',')
          .map((c) => c.replace(/=$/, ''));
        const cell = (p: FakeProc, c: string) =>
          c === 'pid'
            ? String(p.pid)
            : c === 'uid'
              ? String(p.uid)
              : c === 'comm'
                ? p.comm
                : c === 'command' || c === 'args'
                  ? `${p.comm}${p.args ? ` ${p.args}` : ''}`
                  : '?';
        return ok(procs.map((p) => `${cols.map((c) => cell(p, c)).join(' ')}\n`).join(''));
      }
      if (cmd === 'loginctl' && (args[0] === 'enable-linger' || args[0] === 'disable-linger')) {
        const f = join(root, 'var/lib/systemd/linger', args[1] as string);
        if (args[0] === 'enable-linger') {
          mkdirSync(join(root, 'var/lib/systemd/linger'), { recursive: true });
          writeFileSync(f, '');
        } else rmSync(f, { force: true });
        return ok();
      }
      // subordinate ids: `usermod --add-subuids <s-e> --add-subgids <s-e> <user>` and the --del forms
      if (cmd === 'usermod' && args.some((a) => /^--(add|del)-sub[ug]ids$/.test(a))) {
        const name = args[args.length - 1] as string;
        for (let i = 0; i < args.length - 1; i++) {
          const m = /^--(add|del)-sub([ug])ids$/.exec(args[i] as string);
          if (!m) continue;
          const [s, e] = String(args[i + 1])
            .split('-')
            .map(Number) as [number, number];
          const file = join(root, 'etc', m[2] === 'u' ? 'subuid' : 'subgid');
          const line = `${name}:${s}:${e - s + 1}`;
          mkdirSync(join(root, 'etc'), { recursive: true });
          if (m[1] === 'add') appendFileSync(file, `${line}\n`);
          else if (existsSync(file))
            writeFileSync(
              file,
              readFileSync(file, 'utf8')
                .split('\n')
                .filter((l) => l !== line)
                .join('\n'),
            );
        }
        return ok();
      }
      if (cmd === 'groupadd') {
        groups.set(args[args.length - 1] as string, 985);
        return ok();
      }
      if (cmd === 'id') {
        const u = users.get(args[1] as string);
        return u ? ok(`${[u.name, ...(u.groups ?? [])].join(' ')}\n`) : { code: 1, stdout: '', stderr: '' };
      }
      if (cmd === 'gpasswd' && args[0] === '-d') {
        const u = users.get(args[1] as string);
        if (u) u.groups = (u.groups ?? []).filter((g) => g !== args[2]);
        return ok();
      }
      if (cmd === 'usermod' && args[0] === '-aG') {
        const u = users.get(args[2] as string);
        if (u) u.groups = [...(u.groups ?? []), args[1] as string];
        return ok();
      }
      if (cmd === 'useradd') {
        const name = args[args.length - 1] as string;
        const home = `/home/${name}`;
        // 990 for the first, the next free id for a second runner on the same machine
        let uid = 990;
        while ([...users.values()].some((u) => u.uid === uid)) uid++;
        users.set(name, { name, uid, gid: uid, home, groups: [] });
        mkdirSync(join(root, home), { recursive: true });
        return ok();
      }
      if (cmd === 'visudo') {
        const r = spawnSync('visudo', args, { encoding: 'utf8' });
        return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      }
      if (cmd === 'git') return ok(`${opts.git ?? 'git version 2.53.0'}\n`);
      // `runuser -u <user> -- rm -rf -- <path>`: the removal as that user
      // `sudo -u <user> -- /bin/rm -rf -- <path>`: the same on macOS
      if (cmd === 'sudo' && args.includes('/bin/rm')) {
        rmSync(args[args.length - 1] as string, { recursive: true, force: true });
        return ok();
      }
      if (cmd === 'runuser' && args.includes('rm')) {
        rmSync(args[args.length - 1] as string, { recursive: true, force: true });
        return ok();
      }
      return ok();
    },
  };
  return { sys, root, calls, out, err, users, groups, procs };
}

export interface FakeSys {
  platform: string;
  root: string;
  execPath: string;
  uid: () => number;
  env: Record<string, string>;
  now: () => Date;
  dryRun: boolean;
  ownerAliases: number[];
  rootUid: number;
  out: (l: string) => void;
  err: (l: string) => void;
  chown: (...a: unknown[]) => void;
  fchown: (...a: unknown[]) => void;
  pidAlive: (pid: number) => boolean;
  ask: (q: string) => Promise<string>;
  ancestors: () => { pid: number; uid: number }[];
  isTTY: () => boolean;
  sleep: (ms: number) => void;
  run: (cmd: string, args: string[], o?: { input?: string }) => Result;
}

export const RUNNER: FakeUser = {
  name: 'guildwise-runner',
  uid: 990,
  gid: 990,
  home: '/home/guildwise-runner',
};
export const ALICE: FakeUser = { name: 'alice', uid: 1000, gid: 1000, home: '/home/alice' };
