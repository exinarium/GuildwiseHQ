/**
 * A pretend Mac for the Apple build commands: every call to macOS goes through AppleSystem, so a fake that records calls
 * and answers them is enough to run everything on Linux. System paths are mapped into a temp folder (ctx.sysPath).
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AppleCtx } from '../../src/apple/commands.ts';
import { MARK_KEYS } from '../../src/apple/mark.ts';
import { APPLE_ROOT, slotPaths } from '../../src/apple/names.ts';
import type { AppleSystem, Lstat, MacUser, Ran, Started } from '../../src/apple/system.ts';
import { TAR_END, tarEntry } from '../../src/apple/tar-read.ts';

export const SHA = 'a'.repeat(40);
export const BUILD_UID = 612;
export const RUNNER = { name: 'alice', uid: 501 };

export interface Call {
  cmd: string;
  args: string[];
  input?: string;
}
export interface BrokerAnswer {
  stdout?: Buffer;
  stderr?: string;
  code?: number | null;
  signal?: string | null;
  /** hold the run open until release() is called (for a stop halfway) */
  hold?: boolean;
  /** throw while starting (a crash of the launcher) */
  crash?: boolean;
}

const dirStat = (uid = 0, mode = 0o755): Lstat => ({
  uid,
  gid: 0,
  mode,
  size: 0,
  isFile: false,
  isDir: true,
  isLink: false,
});
const fileStat = (uid = 0, mode = 0o644, size = 100): Lstat => ({
  uid,
  gid: 0,
  mode,
  size,
  isFile: true,
  isDir: false,
  isLink: false,
});

export const RECIPE = {
  version: 1,
  projectPath: 'ios',
  container: { project: 'Game.xcodeproj' },
  kinds: {
    build: { targets: [{ scheme: 'Game', platform: 'iOS' }] },
    phone: { scheme: 'Game', device: 'iPhone 17' },
    watch: { scheme: 'GameWatch', device: 'Apple Watch Series 11 (46mm)', pairWith: 'phone' },
  },
};

export function sourceTar(sha = SHA): Buffer {
  return Buffer.concat([
    tarEntry('pax_global_header', Buffer.from(`52 comment=${sha}\n`), 'g'),
    tarEntry('ios/', Buffer.alloc(0), '5'),
    tarEntry('ios/Game.xcodeproj/', Buffer.alloc(0), '5'),
    tarEntry('ios/main.swift', Buffer.from('print(1)\n')),
    TAR_END,
  ]);
}

export function goodResult(): Buffer {
  return Buffer.concat([
    tarEntry('counts.json', Buffer.from('{"passed":3,"failed":0,"skipped":1}')),
    tarEntry(
      'steps.json',
      Buffer.from(
        '[{"name":"build-for-testing","ok":true,"seconds":5},{"name":"test-without-building","ok":true,"seconds":7},{"name":"results","ok":true,"seconds":1}]',
      ),
    ),
    tarEntry('full.log', Buffer.from('warning: x\nerror: boom\nok\n')),
    TAR_END,
  ]);
}

export function fakeMac(
  o: {
    platform?: NodeJS.Platform;
    broker?: (verb: string, argv: string[], input: Buffer) => BrokerAnswer;
    tty?: boolean;
    admin?: boolean;
    recipe?: object | string;
    tar?: Buffer;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'gw-apple-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const calls: Call[] = [];
  const starts: Call[] = [];
  const events: string[] = [];
  const p = slotPaths(1);
  const users = new Map<string, MacUser>();
  const groups = new Map<string, { gid: number; generatedUid: string }>();
  const members = new Set<string>();
  const stats = new Map<string, Lstat>();
  let releaseRun: () => void = () => {};
  const verbs = { now: 0, max: 0 };

  const recipeText = typeof o.recipe === 'string' ? o.recipe : JSON.stringify(o.recipe ?? RECIPE);
  const broker: NonNullable<typeof o.broker> =
    o.broker ?? ((v: string): BrokerAnswer => (v === 'run' ? { stdout: goodResult(), code: 0 } : {}));

  const sys: AppleSystem = {
    platform: o.platform ?? 'darwin',
    me: () => RUNNER,
    user: (n) => users.get(n) ?? null,
    group: (n) => groups.get(n) ?? null,
    isMember: (u, g) => members.has(`${u}:${g}`),
    lstat: (abs) => stats.get(abs) ?? null,
    async run(cmd, args, opts): Promise<Ran> {
      calls.push({
        cmd,
        args: [...args],
        ...(opts?.input !== undefined ? { input: String(opts.input) } : {}),
      });
      const ok = (stdout: string | Buffer = '', code = 0): Ran => ({
        code,
        signal: null,
        stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
        stderr: '',
      });
      if (cmd === 'git') {
        const sub = args[args.indexOf('-c', 4) + 2];
        if (sub === 'rev-parse') return ok(`${SHA}\n`);
        if (sub === 'cat-file' && args.includes('blob')) return ok(recipeText);
        if (sub === 'cat-file') return ok();
        if (sub === 'ls-tree' && args.includes('-d')) return ok('040000 tree abc\tios\n');
        if (sub === 'ls-tree') return ok('ios/main.swift\0');
        if (sub === 'archive') return ok(o.tar ?? sourceTar());
      }
      if (cmd === '/usr/bin/sudo' && args[0] === '-n') {
        const verb = args[args.indexOf('/Library/GuildwiseApple/broker') + 1] as string;
        events.push(`broker:${verb}`);
        const a = broker(verb, [...args], Buffer.alloc(0));
        if (verb === 'reset' || verb === 'stop') {
          verbs.now++;
          verbs.max = Math.max(verbs.max, verbs.now);
          await new Promise((r) => setTimeout(r, 15));
          verbs.now--;
        }
        if (verb === 'reset') return ok(a.stdout ?? '{"ok":true}\n', a.code ?? 0);
        if (verb === 'hello')
          return ok(
            a.stdout ??
              '{"markOk":true,"xcode":{"version":"27.3"},"runtimes":[1],"identities":0,"simulatorService":"own"}\n',
            a.code ?? 0,
          );
        return ok(a.stdout ?? '', a.code ?? 0);
      }
      return ok();
    },
    start(cmd, args): Started {
      starts.push({ cmd, args: [...args] });
      events.push('start');
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const input: Buffer[] = [];
      stdin.on('data', (c) => input.push(Buffer.from(c)));
      let resolve!: (v: { code: number | null; signal: string | null }) => void;
      const exited = new Promise<{ code: number | null; signal: string | null }>((r) => {
        resolve = r;
      });
      const finish = (a: BrokerAnswer) => {
        if (a.stdout) stdout.write(a.stdout);
        if (a.stderr) stderr.write(a.stderr);
        stdout.end();
        stderr.end();
        resolve({ code: a.code ?? 0, signal: a.signal ?? null });
      };
      stdin.on('finish', () => {
        const a = broker('run', [...args], Buffer.concat(input));
        calls.push({ cmd: 'broker-input', args: [], input: Buffer.concat(input).toString('latin1') });
        if (a.crash) {
          stdout.destroy(new Error('the launcher crashed'));
          stderr.end();
          resolve({ code: null, signal: 'SIGSEGV' });
        } else if (a.hold) releaseRun = () => finish({ ...a, hold: false, code: 137 });
        else finish(a);
      });
      return {
        pid: 4242,
        stdin,
        stdout,
        stderr,
        exited,
        kill: () => finish({ code: null, signal: 'SIGKILL' }),
      };
    },
    now: () => new Date(2027, 0, 1, 10, 0, 0),
    isTTY: () => o.tty ?? true,
  };
  if (o.admin !== false) members.add(`${RUNNER.name}:admin`);

  const ctx: AppleCtx = {
    sys,
    dataDir,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    adminArgv: (args) => ['/usr/local/lib/guildwise/admin/guildwise-admin', ...args],
    sysPath: (abs) => join(root, abs),
    alive: (pid) => pid === 9999,
    pid: 9999,
    rand: () => 'ab12',
  };
  const out: string[] = [];
  const err: string[] = [];

  const put = (abs: string, text: string, st: Lstat) => {
    mkdirSync(dirname(join(root, abs)), { recursive: true });
    writeFileSync(join(root, abs), text);
    stats.set(abs, st);
  };
  const mark = (over: Record<string, unknown> = {}) => ({
    v: 1,
    slot: 1,
    buildUser: p.buildUser,
    uid: BUILD_UID,
    gid: 613,
    userGeneratedUid: 'USER-GUID',
    groupGeneratedUid: 'GROUP-GUID',
    home: p.home,
    runnerUser: RUNNER.name,
    runnerUid: RUNNER.uid,
    createdAt: '2027-01-01T08:00:00.000Z',
    madeBy: 'guildwise-admin apple setup',
    ...over,
  });

  /** A Mac where setup has run: root-owned folders, the mark, the build user. */
  const installed = () => {
    for (const d of ['/', '/Library', APPLE_ROOT, `${APPLE_ROOT}/people`, p.dir]) stats.set(d, dirStat());
    mkdirSync(join(root, p.control), { recursive: true });
    stats.set(p.control, dirStat(RUNNER.uid));
    put(p.mark, JSON.stringify(mark()), fileStat());
    for (const k of MARK_KEYS) void k;
    users.set(p.buildUser, {
      name: p.buildUser,
      uid: BUILD_UID,
      gid: 613,
      generatedUid: 'USER-GUID',
      home: p.home,
    });
    groups.set(p.buildUser, { gid: 613, generatedUid: 'GROUP-GUID' });
    put('/Library/GuildwiseApple/broker', '#!broker', fileStat(0, 0o755));
    put(
      p.sudoers,
      `${RUNNER.name} ALL=(${p.buildUser}) NOPASSWD: ${APPLE_ROOT}/broker\n`,
      fileStat(0, 0o440),
    );
    put(p.profile, 'PROFILE', fileStat());
    writeFileSync(join(dataDir, 'apple-profile-placeholder'), '');
  };

  return {
    root,
    dataDir,
    sys,
    ctx,
    calls,
    starts,
    events,
    out,
    err,
    users,
    groups,
    members,
    stats,
    put,
    mark,
    installed,
    p,
    release: () => releaseRun(),
    verbs,
    /** the calls that would change the build user: everything that is not a read */
    brokerCalls: () => calls.filter((c) => c.cmd === '/usr/bin/sudo'),
  };
}
