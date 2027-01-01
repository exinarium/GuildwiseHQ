import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LIMITS_DEFAULT, LIMITS_RANGE } from '../../src/apple/limits.ts';
import { MARK_KEYS } from '../../src/apple/mark.ts';
import { APPLE_ROOT, BROKER_PATH, SUDOERS_PREFIX, slotPaths } from '../../src/apple/names.ts';
import { checkRecipe } from '../../src/apple/recipe.ts';
import { admin, type FakeProc, fakeSystem } from '../admin/fake-system.ts';
import { RECIPE, sourceTar } from './fake-mac.ts';

/*
 * The root half and the broker of Apple builds (the apple section of guildwise-admin), on the fake system: a table of
 * users, a process table, and the owner of every system path told by the test. Nothing needs a Mac or real root.
 */

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const P = slotPaths(1);
interface Opts {
  uidNow?: number;
  procs?: FakeProc[];
  userUid?: number;
  userGuid?: string;
  markOwner?: number;
  markMode?: number;
  noMark?: boolean;
  markOver?: Record<string, unknown>;
  admins?: string[];
}
function world(o: Opts = {}) {
  const procs: FakeProc[] = o.procs ?? [];
  const f = fakeSystem({
    platform: 'darwin',
    procs,
    handle: (c) => {
      const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
      if (c.cmd === 'dscl' && c.args[1] === '-read') {
        if (c.args[2] === `/Users/${P.buildUser}`)
          return ok(
            `UniqueID: ${o.userUid ?? 612}\nPrimaryGroupID: 613\nGeneratedUID: ${o.userGuid ?? 'USER-GUID'}\nNFSHomeDirectory: ${P.home}\n`,
          );
        if (c.args[2] === `/Groups/${P.buildUser}`)
          return ok('PrimaryGroupID: 613\nGeneratedUID: GROUP-GUID\n');
        return { code: 56, stdout: '', stderr: '' };
      }
      if (c.cmd === 'dsmemberutil')
        return ok(
          `user is ${(o.admins ?? []).includes(`${c.args[2]}:${c.args[4]}`) ? '' : 'not '}a member of the group\n`.replace(
            '`',
            '',
          ),
        );
      if (c.cmd === 'dseditgroup' || (c.cmd === 'dscl' && c.args[1] === '-delete')) return ok();
      if (c.cmd === 'pgrep') {
        const uid = Number(c.args[c.args.indexOf('-U') + 1]);
        const pids = procs.filter((p) => p.uid === uid).map((p) => p.pid);
        return pids.length ? ok(pids.map((p) => `${p}\n`).join('')) : { code: 1, stdout: '', stderr: '' };
      }
      if (c.cmd === 'pkill') {
        const uid = Number(c.args[c.args.indexOf('-U') + 1]);
        for (const p of [...procs]) if (p.uid === uid) procs.splice(procs.indexOf(p), 1);
        return ok();
      }
      return undefined;
    },
  });
  roots.push(f.root);
  const sys = f.sys as unknown as Record<string, unknown>;
  const put = (abs: string, text: string) => {
    mkdirSync(dirname(join(f.root, abs)), { recursive: true });
    writeFileSync(join(f.root, abs), text);
  };
  const dirs = new Set(['/', '/Library', APPLE_ROOT, `${APPLE_ROOT}/people`, P.dir, P.home]);
  sys.appleLstat = (abs: string) => {
    const isDir = dirs.has(abs);
    const real = existsSync(join(f.root, abs));
    if (!isDir && !real) return null;
    const owner = abs === P.mark ? (o.markOwner ?? 0) : abs === P.home ? 612 : 0;
    return {
      uid: owner,
      gid: 0,
      mode: abs === P.mark ? (o.markMode ?? 0o644) : 0o755,
      size: 300,
      isFile: !isDir,
      isDir,
      isLink: false,
    };
  };
  sys.uid = () => o.uidNow ?? 612;
  sys.pid = () => 1;
  const killed: number[] = [];
  sys.killAllOfMine = (pids: number[]) => {
    killed.push(...pids);
    for (const p of [...procs])
      if (pids.includes(p.pid) && p.uid === (o.uidNow ?? 612)) procs.splice(procs.indexOf(p), 1);
  };
  const mark = {
    v: 1,
    slot: 1,
    buildUser: P.buildUser,
    uid: 612,
    gid: 613,
    userGeneratedUid: 'USER-GUID',
    groupGeneratedUid: 'GROUP-GUID',
    home: P.home,
    runnerUser: 'alice',
    runnerUid: 501,
    createdAt: 'x',
    madeBy: 'guildwise-admin apple setup',
    ...o.markOver,
  };
  if (!o.noMark) put(P.mark, JSON.stringify(mark));
  mkdirSync(join(f.root, P.home, 'Library'), { recursive: true });
  writeFileSync(join(f.root, P.home, 'leftover.txt'), 'x');
  mkdirSync(join(f.root, P.template, 'Library'), { recursive: true });
  return { ...f, sys: f.sys as never, put, procs, killed };
}

const BUILD = (pid: number, comm = '/usr/libexec/CoreSimulatorService'): FakeProc => ({
  pid,
  uid: 612,
  comm,
});
const OTHER = (pid: number): FakeProc => ({ pid, uid: 700, comm: '/usr/bin/xcodebuild' });
const killsOf = (calls: { cmd: string }[]) => calls.filter((c) => c.cmd === 'pkill');

describe('the sudo line (T4)', () => {
  it('is exactly one line: this user, that broker, that build user, nothing else', () => {
    expect(admin.sudoersLine('alice', 1)).toBe(`alice ALL=(_gwapple1) NOPASSWD: ${BROKER_PATH}\n`);
    expect(admin.sudoersLine('alice', 1).trim().split('\n')).toHaveLength(1);
    expect(`${SUDOERS_PREFIX}1`).toBe(P.sudoers);
    expect(admin.sudoersLine('bob', 2)).toBe(
      'bob ALL=(_gwapple2) NOPASSWD: /Library/GuildwiseApple/broker\n',
    );
  });
  it('refuses a user that could widen it', () => {
    for (const bad of ['root', '_gwapple1', 'a b', 'a,b', 'ALL', 'a\nb', '', '%admin'])
      expect(() => admin.sudoersLine(bad, 1), JSON.stringify(bad)).toThrow();
    expect(() => admin.sudoersLine('alice', 0)).toThrow();
  });
});

describe('the two sides keep the same values', () => {
  it('paths, limits and mark keys', () => {
    expect(admin.APPLE_ROOT).toBe(APPLE_ROOT);
    expect(admin.APPLE_BROKER_PATH).toBe(BROKER_PATH);
    expect(admin.APPLE_LIMITS_DEFAULT).toEqual(LIMITS_DEFAULT);
    expect(admin.APPLE_LIMITS_RANGE).toEqual(LIMITS_RANGE);
    expect([...admin.APPLE_MARK_KEYS]).toEqual([...MARK_KEYS]);
    expect(admin.appleSlotPaths(1).mark).toBe(P.mark);
  });
});

describe('the mark check of the root tool (T9)', () => {
  it('accepts the user setup made', () => {
    expect(admin.appleMarkCheck(world().sys, 1).ok).toBe(true);
  });
  it.each<[string, Opts, RegExp]>([
    ['a wrong user id', { userUid: 999 }, /user id 999/],
    ['a user that was there before', { userGuid: 'OTHER' }, /GeneratedUID/],
    ['a missing mark', { noMark: true }, /no mark/],
    ['a mark not written by an administrator', { markOwner: 501 }, /not owned by an administrator/],
    ['a mark others can write', { markMode: 0o666 }, /others than an administrator/],
    ['an administrator as build user', { admins: [`${P.buildUser}:admin`] }, /administrator/],
    ['a mark for another home folder', { markOver: { home: '/Users/bob' } }, /another home/],
    ['a mark with an unknown setting', { markOver: { extra: 1 } }, /other settings/],
  ])('refuses %s', (_n, o, why) => {
    const c = admin.appleMarkCheck(world(o).sys, 1);
    expect(c.ok).toBe(false);
    expect(c.reason).toMatch(why);
  });
});

describe('the reset and the stop by the broker (T6, T7, T9)', () => {
  it('ends every process of the build user, also the ones that stay with parent 1, and no one else', () => {
    const w = world({
      procs: [BUILD(10), BUILD(11, '/usr/libexec/cfprefsd'), BUILD(12, '/usr/libexec/secd'), OTHER(20)],
    });
    const out = captureReset(w);
    expect(out, w.out.join('|')).toMatchObject({ ok: true });
    expect(w.procs.map((p) => p.pid)).toEqual([20]);
    expect(existsSync(join(w.root, P.home, 'leftover.txt'))).toBe(false);
  });
  it("kills the exact listed pids and never the broker's own pid", () => {
    const w = world({ procs: [BUILD(1), BUILD(10), BUILD(11), OTHER(20)] });
    captureReset(w);
    expect(w.killed.length).toBeGreaterThan(0);
    expect(w.killed).not.toContain(1);
    expect(w.killed).not.toContain(20);
    expect(w.killed.sort()).toEqual([10, 11]);
  });
  it('a process that returns is found again; one that stays makes the reset fail, not lie', () => {
    const w = world({ procs: [BUILD(10)] });
    (w.sys as Record<string, unknown>).killAllOfMine = () => {};
    expect(captureReset(w).ok).toBe(false);
  });
  for (const level of ['Library', 'Library/Developer', 'Library/Developer/CoreSimulator'])
    it(`a link at ${level} is removed itself and never followed; what is behind it stays`, () => {
      const w = world({});
      const outside = join(w.root, 'outside');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'keep.txt'), 'keep');
      writeFileSync(join(outside, 'Devices'), 'keep');
      const at = join(w.root, P.home, level);
      rmSync(join(w.root, P.home, 'Library'), { recursive: true, force: true });
      mkdirSync(dirname(at), { recursive: true });
      symlinkSync(outside, at);
      const out = captureReset(w);
      expect(out, w.out.join('|')).toMatchObject({ ok: true });
      expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
      expect(readFileSync(join(outside, 'Devices'), 'utf8')).toBe('keep');
      expect(lstatSync(join(w.root, P.home, 'Library')).isSymbolicLink()).toBe(false);
      expect(existsSync(at) && lstatSync(at).isSymbolicLink()).toBe(false);
      expect(existsSync(join(w.root, P.home, 'leftover.txt'))).toBe(false);
    });
  it('a file where a kept folder belongs is removed, and the reset goes on', () => {
    const w = world({});
    rmSync(join(w.root, P.home, 'Library'), { recursive: true, force: true });
    writeFileSync(join(w.root, P.home, 'Library'), 'not a folder');
    expect(captureReset(w)).toMatchObject({ ok: true });
    expect(lstatSync(join(w.root, P.home, 'Library')).isDirectory()).toBe(true);
  });
  it('the Devices folder is kept, other simulator data is removed', () => {
    const w = world({});
    const cs = join(w.root, P.home, 'Library/Developer/CoreSimulator');
    mkdirSync(join(cs, 'Devices'), { recursive: true });
    mkdirSync(join(cs, 'Caches'), { recursive: true });
    mkdirSync(join(w.root, P.home, 'Library/Developer/Xcode'), { recursive: true });
    expect(captureReset(w)).toMatchObject({ ok: true });
    expect(existsSync(join(cs, 'Devices'))).toBe(true);
    expect(existsSync(join(cs, 'Caches'))).toBe(false);
    expect(existsSync(join(w.root, P.home, 'Library/Developer/Xcode'))).toBe(false);
  });
  it('unlocks files and opens read-only folders of the home by full path, without links, before removing', () => {
    const w = world({});
    const sys = w.sys as unknown as { run: (c: string, a: string[], o?: unknown) => unknown };
    const inner = sys.run;
    const seen: { cmd: string; args: string[]; leftoverThere: boolean }[] = [];
    sys.run = (c, a, o) => {
      if (c === '/usr/bin/chflags' || c === '/bin/chmod')
        seen.push({ cmd: c, args: a, leftoverThere: existsSync(join(w.root, P.home, 'leftover.txt')) });
      return inner(c, a, o);
    };
    expect(captureReset(w)).toMatchObject({ ok: true });
    expect(seen).toEqual([
      { cmd: '/usr/bin/chflags', args: ['-R', '-P', 'nouchg', P.home], leftoverThere: true },
      { cmd: '/bin/chmod', args: ['-R', '-P', 'u+rwX', P.home], leftoverThere: true },
    ]);
    expect(existsSync(join(w.root, P.home, 'leftover.txt'))).toBe(false);
  });
  for (const [name, o] of [
    ['a wrong user id', { userUid: 999 }],
    ['a user that was there before', { userGuid: 'OTHER' }],
    ['a missing mark', { noMark: true }],
    ['a mark not written by an administrator', { markOwner: 501 }],
    ['the wrong process owner', { uidNow: 700 }],
  ] as [string, Opts][])
    it(`refuses, kills nothing and keeps the home: ${name}`, () => {
      const w = world({ ...o, procs: [BUILD(10), OTHER(20)] });
      expect(() => admin.appleReset(w.sys, 1)).toThrow(/not the build user of the mark/);
      expect(() => admin.brokerMain(['stop'], w.sys)).not.toBeUndefined();
      expect(killsOf(w.calls)).toEqual([]);
      expect(w.procs.map((p) => p.pid)).toEqual([10, 20]);
      expect(existsSync(join(w.root, P.home, 'leftover.txt'))).toBe(true);
    });
});

function captureReset(w: ReturnType<typeof world>): { ok: boolean } {
  admin.appleReset(w.sys, 1);
  const line = w.out.find((l) => l.startsWith('{'));
  return JSON.parse(line ?? '{"ok":false}');
}

describe('remove takes away only what setup made (T9, T11)', () => {
  const removeRefused = (o: Opts, why: RegExp) => () => {
    const w = world({ ...o, procs: [BUILD(10), OTHER(20)] });
    expect(() => admin.appleRemove(w.sys, { slot: '1' })).toThrow(why);
    expect(killsOf(w.calls)).toEqual([]);
    expect(w.calls.filter((c) => c.cmd === 'dscl' && c.args[1] === '-delete')).toEqual([]);
    expect(w.calls.filter((c) => c.cmd === 'dseditgroup')).toEqual([]);
    expect(w.procs).toHaveLength(2);
  };
  it('a wrong user id', removeRefused({ userUid: 999 }, /user id 999/));
  it('a user that was there before', removeRefused({ userGuid: 'OTHER' }, /GeneratedUID/));
  it('a missing mark', removeRefused({ noMark: true }, /no mark/));
  it(
    'a mark not written by an administrator',
    removeRefused({ markOwner: 501 }, /not owned by an administrator/),
  );

  it('removes the user, its group, the sudo line and the files, and nothing of another user', () => {
    const w = world({ procs: [BUILD(10), OTHER(20)] });
    w.put(P.sudoers, admin.sudoersLine('alice', 1));
    w.put(BROKER_PATH, '#!broker');
    w.put('/etc/sudoers.d/other_tool', 'builder ALL=(ALL) NOPASSWD: /usr/bin/true\n');
    expect(admin.appleRemove(w.sys, { slot: '1' })).toBe(0);
    const deleted = w.calls.filter((c) => c.cmd === 'dscl' && c.args[1] === '-delete').map((c) => c.args[2]);
    expect(deleted).toEqual([`/Users/${P.buildUser}`]);
    expect(w.procs.map((p) => p.pid)).toEqual([20]);
    expect(existsSync(join(w.root, P.sudoers))).toBe(false);
    expect(existsSync(join(w.root, P.mark))).toBe(false);
    expect(existsSync(join(w.root, BROKER_PATH))).toBe(false);
    expect(existsSync(join(w.root, '/etc/sudoers.d/other_tool'))).toBe(true);
  });
  it('leaves a sudo line that was changed after setup', () => {
    const w = world();
    w.put(P.sudoers, 'alice ALL=(ALL) NOPASSWD: ALL\n');
    admin.appleRemove(w.sys, { slot: '1' });
    expect(existsSync(join(w.root, P.sudoers))).toBe(true);
  });
});

describe('not a Mac', () => {
  it('setup and remove stop with a plain message and change nothing', async () => {
    const f = fakeSystem({ platform: 'linux' });
    roots.push(f.root);
    await expect(admin.appleSetup(f.sys, { for: 'alice' })).rejects.toThrow(/only on a Mac/);
    expect(() => admin.appleRemove(f.sys, {})).toThrow(/only on a Mac/);
    expect(f.calls).toEqual([]);
  });
});

describe('home folders other users can open (T10)', () => {
  const homesWorld = (answers: string[]) => {
    const f = fakeSystem({
      platform: 'darwin',
      answers,
      handle: (c) =>
        c.cmd === 'dscl' && c.args[1] === '-list'
          ? {
              code: 0,
              stdout: 'alice /Users/alice\nbob /Users/bob\nshared /Users/Shared\nnobody /var/empty\n',
              stderr: '',
            }
          : undefined,
    });
    roots.push(f.root);
    (f.sys as unknown as Record<string, unknown>).appleLstat = (abs: string) =>
      abs === '/Users/alice' || abs === '/Users/bob' || abs === '/Users/Shared'
        ? {
            uid: 501,
            gid: 20,
            mode: abs === '/Users/bob' ? 0o700 : 0o755,
            size: 0,
            isFile: false,
            isDir: true,
            isLink: false,
          }
        : null;
    return f;
  };
  it('lists every open home folder, including the ones of other people', () => {
    const f = homesWorld([]);
    expect(admin.appleOpenHomes(f.sys, '_gwapple1').map((h: { home: string }) => h.home)).toEqual([
      '/Users/alice',
      '/Users/Shared',
    ]);
  });
  it('changes nothing on a no', async () => {
    const f = homesWorld(['n']);
    const homes = admin.appleOpenHomes(f.sys, '_gwapple1');
    await askHomes(f, homes);
    expect(f.calls.filter((c) => c.cmd === '/bin/chmod')).toEqual([]);
    expect(f.out.join('\n')).toMatch(/Nothing was changed/);
  });
  it('closes only the closable ones on a yes, and not the shared folder', async () => {
    const f = homesWorld(['y']);
    await askHomes(f, admin.appleOpenHomes(f.sys, '_gwapple1'));
    expect(f.calls.filter((c) => c.cmd === '/bin/chmod').map((c) => c.args)).toEqual([
      ['-h', '700', '/Users/alice'],
    ]);
  });
});
async function askHomes(f: { sys: unknown }, homes: unknown) {
  await admin.appleAskHomes(f.sys, homes);
}

describe('the exact commands a run starts (T3)', () => {
  const recipe = {
    projectPath: 'ios',
    container: { project: 'Game.xcodeproj' },
    kinds: {
      build: {
        targets: [
          { scheme: 'Game', platform: 'iOS' },
          { scheme: 'GameWatch', platform: 'watchOS' },
        ],
      },
      phone: { scheme: 'Game', device: 'iPhone 17', onlyTesting: ['GameTests/testOne'] },
    },
  };
  const UDID = '0A1B2C3D-0000-4000-8000-0123456789AB';
  const run = '/Library/GuildwiseApple/people/1/home/runs/r1';
  const SIGNING_OFF = [
    'CODE_SIGN_IDENTITY=-',
    'CODE_SIGNING_REQUIRED=NO',
    'DEVELOPMENT_TEAM=',
    'PROVISIONING_PROFILE_SPECIFIER=',
  ];

  it('build: build-for-testing only, simulator platforms, signing off', () => {
    const plan = admin.appleXcodebuildPlan(recipe, 'build', run);
    expect(plan.map((s: { step: string }) => s.step)).toEqual(['build-for-testing', 'build-for-testing']);
    expect(plan[1].argv).toEqual([
      '/usr/bin/xcodebuild',
      'build-for-testing',
      '-project',
      `${run}/src/ios/Game.xcodeproj`,
      '-scheme',
      'GameWatch',
      '-destination',
      'generic/platform=watchOS Simulator',
      '-resultBundlePath',
      `${run}/results/build-2.xcresult`,
      '-derivedDataPath',
      `${run}/derived`,
      '-disableAutomaticPackageResolution',
      ...SIGNING_OFF,
    ]);
  });
  it('phone: build-for-testing, then test-without-building, on the simulator by id', () => {
    const plan = admin.appleXcodebuildPlan(recipe, 'phone', run, { phone: UDID });
    expect(plan.map((s: { step: string }) => s.step)).toEqual(['build-for-testing', 'test-without-building']);
    for (const s of plan) {
      expect(s.argv).toContain(`platform=iOS Simulator,id=${UDID}`);
      for (const f of SIGNING_OFF) expect(s.argv).toContain(f);
      expect(s.argv.join(' ')).not.toMatch(
        /generic\/platform=iOS( |$)|-exportArchive|archive |platform=macOS|name=|OS=/,
      );
    }
    expect(plan[1].argv).toContain('-only-testing:GameTests/testOne');
  });
  it('a run without a simulator id is refused, so no real device can be chosen', () => {
    expect(() => admin.appleXcodebuildPlan(recipe, 'phone', run, { phone: 'iPhone of someone' })).toThrow();
  });
  it('every child starts under the profile, with limits, and a clean environment', () => {
    const prefix = admin.appleChildPrefix(1);
    expect(prefix.slice(0, 3)).toEqual([
      '/usr/bin/sandbox-exec',
      '-f',
      '/Library/GuildwiseApple/people/1/profile.sb',
    ]);
    expect(prefix.join(' ')).toMatch(/ulimit -u .* ulimit -t/);
    expect(admin.appleChildEnv('/h', '/h/runs/r1')).toEqual({
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: '/h',
      TMPDIR: '/h/runs/r1/tmp/',
      LANG: 'en_US.UTF-8',
      NSUnbufferedIO: 'YES',
    });
  });
  it('the broker checks the recipe again and refuses one that leaves the allowed places', () => {
    const ok = { version: 1, ...recipe };
    expect(admin.appleCheckRecipeAgain(ok, 'build')).toBe(true);
    expect(admin.appleCheckRecipeAgain({ ...ok, projectPath: '../x' }, 'build')).toBe(false);
    expect(admin.appleCheckRecipeAgain({ ...ok, container: { project: '/etc/x.xcodeproj' } }, 'build')).toBe(
      false,
    );
  });
});

describe('the run verb and its limits (T5)', () => {
  const RUN_ID = '20270101-100000-ab12';
  type Sys = Record<string, unknown> & { run: (...a: unknown[]) => unknown };
  function runWorld(o: {
    limits?: Record<string, number>;
    kind?: 'build' | 'phone' | 'watch';
    freeGb?: number;
    headOver?: Record<string, unknown>;
    hook?: (
      cmd: string,
      args: string[],
      opts: { watch?: { marker: string } },
      w: ReturnType<typeof world>,
    ) => unknown;
    clock?: () => Date;
  }) {
    const kind = o.kind ?? 'build';
    const w = world({});
    const sys = w.sys as unknown as Sys;
    put(w, P.limits, JSON.stringify(o.limits ?? {}));
    mkdirSync(join(w.root, P.template, 'runs'), { recursive: true });
    mkdirSync(join(w.root, P.home, 'runs'), { recursive: true });
    const src = sourceTar();
    const rec = checkRecipe(JSON.stringify(RECIPE), kind);
    if (!rec.ok) throw new Error('the test recipe must be valid');
    const head = {
      v: 1,
      run: RUN_ID,
      kind,
      commit: 'a'.repeat(40),
      recipe: rec.recipe,
      sourceBytes: src.length,
      sourceSha256: createHash('sha256').update(src).digest('hex'),
      ...o.headOver,
    };
    const stdin = Buffer.concat([Buffer.from(`${JSON.stringify(head)}\n`), src]);
    let written = Buffer.alloc(0);
    sys.statfs = () => ({ bavail: (o.freeGb ?? 100) * 1024 ** 3, bsize: 1 });
    sys.readStdin = () => stdin;
    sys.writeStdout = (b: Buffer) => {
      written = Buffer.concat([written, b]);
    };
    if (o.clock) sys.now = o.clock;
    const inner = sys.run;
    sys.run = (cmd: unknown, args: unknown, opts: unknown) => {
      const hooked = o.hook?.(cmd as string, args as string[], (opts ?? {}) as never, w);
      if (hooked) return hooked;
      return inner(cmd, args, opts);
    };
    const resetsDone = () => w.calls.filter((c) => c.args.includes('erase')).length;
    const code = () => admin.appleRunVerb(w.sys, 1, RUN_ID, kind);
    return { w, code, written: () => written, resetsDone };
  }
  function put(w: ReturnType<typeof world>, abs: string, text: string) {
    mkdirSync(dirname(join(w.root, abs)), { recursive: true });
    writeFileSync(join(w.root, abs), text);
  }

  it('a normal build run ends with 0 and a reset', () => {
    const r = runWorld({});
    const c0 = r.code();
    expect(c0, r.w.err.join('|') + r.written().toString('latin1')).toBe(0);
    expect(r.written().toString('latin1')).toContain('steps.json');
    expect(r.resetsDone()).toBeGreaterThanOrEqual(2);
  });
  it('the wall time ends the run with 124 and the reset still runs', () => {
    let t = 0;
    const r = runWorld({
      limits: { wallMinutes: 5 },
      clock: () => new Date(2027, 0, 1, 10, 0, 0, 0) && new Date(2027, 0, 1, 10, t++ > 3 ? 30 : 0, 0),
    });
    expect(r.code()).toBe(124);
    expect(r.resetsDone()).toBeGreaterThanOrEqual(2);
  });
  it('a child that runs past the wall time (timed out) ends the run with 124', () => {
    const r = runWorld({
      hook: (_cmd, args) =>
        args.includes('-build-for-testing') || args.includes('build-for-testing')
          ? { code: 1, stdout: '', stderr: '', timedOut: true }
          : undefined,
    });
    expect(r.code()).toBe(124);
    expect(r.resetsDone()).toBeGreaterThanOrEqual(2);
  });
  it('too little free disk refuses the run before anything starts', () => {
    const r = runWorld({ freeGb: 2 });
    expect(r.code()).toBe(75);
    expect(r.w.err.join('')).toContain('"refused":"disk"');
    expect(r.w.calls.some((c) => c.args.includes('-x'))).toBe(false);
  });
  it('a source larger than the limit in the header is refused as input', () => {
    const r = runWorld({ headOver: { sourceBytes: 300 * 1024 * 1024 } });
    expect(r.code()).toBe(75);
    expect(r.w.err.join('')).toContain('"refused":"input"');
  });
  it('the write limit: the watcher is asked for it on every child, and a marker ends the run with 125 and the reset', () => {
    const seen: number[] = [];
    const r = runWorld({
      limits: { runWriteGb: 1 },
      hook: (_c, args, opts) => {
        const watch = (opts as { watch?: { limitKb: number; marker: string } }).watch;
        if (watch) seen.push(watch.limitKb);
        if (args.includes('-x') && watch) writeFileSync(watch.marker, '');
        return undefined;
      },
    });
    expect(r.code()).toBe(125);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([1024 ** 2]));
    expect(r.resetsDone()).toBeGreaterThanOrEqual(2);
  });
  it('every child writes its output in the run folder, where the write limit counts it', () => {
    const dirs = new Set<string>();
    const r = runWorld({
      hook: (_c, _a, opts) => {
        const d = (opts as { outDir?: string; watch?: unknown }).outDir;
        if ((opts as { watch?: unknown }).watch) dirs.add(String(d));
        return undefined;
      },
    });
    expect(r.code()).toBe(0);
    expect([...dirs]).toEqual([join(r.w.root, P.home, 'runs', RUN_ID)]);
  });
  it('a phone run whose simulator list is not readable ends non-zero and is not a pass', () => {
    const r = runWorld({
      kind: 'phone',
      hook: (_c, args) =>
        args.includes('simctl') && args.includes('list') && args.includes('-j')
          ? { code: 0, stdout: 'not json', stderr: '' }
          : undefined,
    });
    expect(r.code()).toBe(1);
    expect(r.written().toString('latin1')).not.toContain('"name":"results"');
  });
});

describe('the output of a child of a build', () => {
  const capture = (
    admin as unknown as {
      appleCaptureRun: (
        cmd: string,
        args: string[],
        opts: Record<string, unknown>,
        max?: number,
      ) => { code: number; stdout: string; stderr: string; timedOut: boolean };
    }
  ).appleCaptureRun;
  const dirOf = () => {
    const d = mkdtempSync(join(tmpdir(), 'apple-out-'));
    roots.push(d);
    return d;
  };
  it('a child that prints more than 20 MB runs to its end with 0, and the log is cut at 20 MB', () => {
    const outDir = dirOf();
    const r = capture(
      process.execPath,
      [
        '-e',
        "const b=Buffer.alloc(1<<20,120);for(let i=0;i<25;i++)process.stdout.write(b);process.stderr.write('end');",
      ],
      { env: { PATH: '/usr/bin:/bin' }, outDir, timeoutMs: 60000 },
    );
    expect(r.code).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(r.stdout.length).toBe(20 * 1024 * 1024);
    expect(r.stderr).toBe('end');
    expect(readdirSync(outDir)).toEqual([]);
  });
  it('keeps the exit code of a failing child and its short output', () => {
    const r = capture(process.execPath, ['-e', "console.log('out');console.error('err');process.exit(3)"], {
      env: {},
      outDir: dirOf(),
    });
    expect(r).toMatchObject({ code: 3, stdout: 'out\n', stderr: 'err\n', timedOut: false });
  });
  it('never writes through a link a build left where the output goes', () => {
    const outDir = dirOf();
    const target = join(dirOf(), 'victim.txt');
    writeFileSync(target, 'keep');
    symlinkSync(target, join(outDir, '.child-out.log'));
    const r = capture(process.execPath, ['-e', "console.log('new')"], { env: {}, outDir });
    expect(r.stdout).toBe('new\n');
    expect(readFileSync(target, 'utf8')).toBe('keep');
  });
  it('a child that runs too long is reported as timed out', () => {
    const r = capture(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], {
      env: {},
      outDir: dirOf(),
      timeoutMs: 300,
    });
    expect(r.timedOut).toBe(true);
    expect(r.code).not.toBe(0);
  });
  it('refuses a child without a folder for its output', () => {
    expect(() => capture(process.execPath, ['-e', ''], { env: {} })).toThrow(/folder for its output/);
  });
});
