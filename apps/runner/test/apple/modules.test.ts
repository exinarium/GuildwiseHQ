import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkDaily,
  joinQueue,
  LIMITS_DEFAULT,
  LimitError,
  parseLimits,
  recordStart,
  releaseLock,
  takeLock,
} from '../../src/apple/limits.ts';
import {
  isBuildUserName,
  isDeviceName,
  isRunnerUserName,
  isSafeRelPath,
  newRunId,
  slotPaths,
} from '../../src/apple/names.ts';
import { checkPng } from '../../src/apple/png.ts';
import { checkRecipe } from '../../src/apple/recipe.ts';
import { parseResultStream, RESULT_CAPS, shortLog, writeResultFolder } from '../../src/apple/results.ts';
import { checkSourceTar, SourceError } from '../../src/apple/source.ts';
import { TAR_END, tarEntry } from '../../src/apple/tar-read.ts';
import { macAppleBuildProfile } from '../../src/box/macos-apple-profile.ts';
import { RECIPE, SHA } from './fake-mac.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'gw-apple-mod-'));
  dirs.push(d);
  return d;
};

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}
function png(w = 2, h = 2): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('the recipe (T1)', () => {
  it.each(['build', 'phone', 'watch'])('accepts the %s kind', (k) => {
    expect(checkRecipe(JSON.stringify(RECIPE), k).ok).toBe(true);
  });
  // biome-ignore lint/suspicious/noExplicitAny: the test bends a JSON recipe in any way
  const refused = (name: string, mutate: (r: Record<string, any>) => void, kind = 'phone', want?: RegExp) =>
    it(name, () => {
      const r = JSON.parse(JSON.stringify(RECIPE));
      mutate(r);
      const c = checkRecipe(JSON.stringify(r), kind);
      expect(c.ok).toBe(false);
      if (want && !c.ok) expect(c.problems.join('\n')).toMatch(want);
    });
  refused(
    'an unknown key at the top',
    (r) => {
      r.signing = true;
    },
    'phone',
    /signing: not a recipe setting/,
  );
  refused(
    'an unknown key inside a kind',
    (r) => {
      r.kinds.phone.network = true;
    },
    'phone',
    /kinds.phone.network/,
  );
  refused('a missing field', (r) => {
    delete r.projectPath;
  });
  refused('a path that leaves', (r) => {
    r.projectPath = '../x';
  });
  refused('an absolute path', (r) => {
    r.projectPath = '/etc';
  });
  refused('a path with a backslash', (r) => {
    r.projectPath = 'a\\b';
  });
  refused('a path that is too deep', (r) => {
    r.projectPath = 'a/b/c/d/e/f/g/h/i';
  });
  refused('a container of the wrong type', (r) => {
    r.container = { project: 'Game.xcworkspace' };
  });
  refused('an odd scheme name', (r) => {
    r.kinds.phone.scheme = 'a;rm -rf /';
  });
  refused('a device name with =', (r) => {
    r.kinds.phone.device = 'a=b';
  });
  refused(
    'a package step',
    (r) => {
      r.packages = [];
    },
    'phone',
    /later version/,
  );
  refused(
    'a tablet kind in the recipe',
    (r) => {
      r.kinds.tablet = {};
    },
    'phone',
    /later version/,
  );
  refused('a helper that runs something else', (r) => {
    r.helper = { cmd: ['sh', '-c', 'x'], port: 8080 };
  });
  it('refuses a bad kind, a tablet run, and a kind the recipe lacks', () => {
    expect(checkRecipe(JSON.stringify(RECIPE), 'sign').ok).toBe(false);
    expect(checkRecipe(JSON.stringify(RECIPE), 'tablet').ok).toBe(false);
    const r = { ...RECIPE, kinds: { phone: RECIPE.kinds.phone } };
    expect(checkRecipe(JSON.stringify(r), 'build').ok).toBe(false);
    expect(checkRecipe(JSON.stringify(r), 'watch').ok).toBe(false);
    expect(checkRecipe('not json', 'build').ok).toBe(false);
  });
});

describe('names and paths (T2)', () => {
  it('safe relative paths', () => {
    for (const p of ['ios', 'a/b.c', 'My App/Game.xcodeproj']) expect(isSafeRelPath(p)).toBe(true);
    for (const p of ['', '..', 'a/../b', './a', '/a', 'a//b', 'a\\b', 'a\nb', '-x/..', 'a/\u0000'])
      expect(isSafeRelPath(p), JSON.stringify(p)).toBe(false);
  });
  it('device names, build users, runner users', () => {
    expect(isDeviceName('iPhone 17')).toBe(true);
    expect(isDeviceName('a=b')).toBe(false);
    expect(isBuildUserName('_gwapple1')).toBe(true);
    expect(isBuildUserName('_gwapple10')).toBe(false);
    expect(isBuildUserName('alice')).toBe(false);
    expect(isRunnerUserName('root')).toBe(false);
    expect(isRunnerUserName('_gwapple1')).toBe(false);
    expect(isRunnerUserName('alice')).toBe(true);
    expect(isRunnerUserName('a b')).toBe(false);
  });
  it('a second person is a second slot with the same layout', () => {
    const a = slotPaths(1);
    const b = slotPaths(2);
    expect(b.dir).toBe('/Library/GuildwiseApple/people/2');
    expect(b.buildUser).toBe('_gwapple2');
    expect(a.mark.replace('/1/', '/2/')).toBe(b.mark);
    expect(() => slotPaths(0)).toThrow();
    expect(() => slotPaths(10)).toThrow();
  });
  it('run ids', () => expect(newRunId(new Date(2027, 0, 1, 10, 0, 0), 'ab12')).toBe('20270101-100000-ab12'));
});

describe('the limits (T5, report 8.1)', () => {
  it('defaults', () => {
    expect(parseLimits(null)).toEqual(LIMITS_DEFAULT);
    expect(LIMITS_DEFAULT).toMatchObject({
      wallMinutes: 30,
      waiting: 5,
      runsPerDay: 40,
      diskFloorGb: 30,
      runWriteGb: 20,
    });
  });
  it('out of range or unknown values fall back, in range ones are kept', () => {
    const l = parseLimits(JSON.stringify({ wallMinutes: 9999, waiting: 3, runsPerDay: -1, extra: 1 }));
    expect(l.wallMinutes).toBe(30);
    expect(l.waiting).toBe(3);
    expect(l.runsPerDay).toBe(40);
    expect(parseLimits('garbage')).toEqual(LIMITS_DEFAULT);
  });
  it('runs per day', () => {
    const d = tmp();
    const f = join(d, 'h.jsonl');
    const now = new Date(2027, 0, 1, 12, 0, 0);
    for (let i = 0; i < 2; i++)
      recordStart(f, { id: String(i), at: now.toISOString(), kind: 'build', commit: SHA });
    recordStart(f, { id: 'old', at: new Date(2026, 11, 30).toISOString(), kind: 'build', commit: SHA });
    expect(() => checkDaily(f, now, { ...LIMITS_DEFAULT, runsPerDay: 3 })).not.toThrow();
    expect(() => checkDaily(f, now, { ...LIMITS_DEFAULT, runsPerDay: 2 })).toThrow(LimitError);
  });
  it('one run at a time, a stale lock is replaced', () => {
    const d = tmp();
    const f = join(d, 'lock');
    expect(takeLock(f, 10, () => false)).toBe(true);
    expect(takeLock(f, 11, (p) => p === 10)).toBe(false);
    expect(takeLock(f, 11, () => false)).toBe(true);
    releaseLock(f, 10);
    expect(existsSync(f)).toBe(true);
    releaseLock(f, 11);
    expect(existsSync(f)).toBe(false);
  });
  it('the waiting line is refused past its limit', () => {
    const d = tmp();
    const lim = { ...LIMITS_DEFAULT, waiting: 2 };
    joinQueue(join(d, 'q'), 'a', 1, lim, () => true);
    joinQueue(join(d, 'q'), 'b', 2, lim, () => true);
    expect(() => joinQueue(join(d, 'q'), 'c', 3, lim, () => true)).toThrow(LimitError);
    // dead waiters do not count
    expect(() => joinQueue(join(d, 'q'), 'c', 3, lim, () => false)).not.toThrow();
  });
});

describe('a hostile result from the broker (T7)', () => {
  const parse = (...entries: Buffer[]) => parseResultStream(Buffer.concat([...entries, TAR_END]));
  const counts = tarEntry('counts.json', Buffer.from('{"passed":1,"failed":0,"skipped":0}'));

  it('a real picture is kept, with its size', () => {
    const p = parse(tarEntry('shots/home.png', png(4, 3)));
    expect(p.shots).toHaveLength(1);
    expect(p.shots[0]).toMatchObject({ width: 4, height: 3 });
  });
  it('a false picture is refused', () => {
    const p = parse(tarEntry('shots/a.png', Buffer.from('<html>not a picture</html>')));
    expect(p.shots).toEqual([]);
    expect(p.refused[0]?.why).toMatch(/not a real picture/);
    const bent = png();
    bent[bent.length - 20] = (bent[bent.length - 20] ?? 0) ^ 0xff;
    expect(checkPng(bent).ok).toBe(false);
    expect(checkPng(Buffer.concat([png(), Buffer.from('x')])).ok).toBe(false);
  });
  it('links are refused and never followed, whatever they point to', () => {
    const p = parse(
      tarEntry('shots/a.png', Buffer.alloc(0), '2', '/etc/passwd'),
      tarEntry('full.log', Buffer.alloc(0), '1', '/etc/shadow'),
      tarEntry('shots', Buffer.alloc(0), '5'),
      counts,
    );
    expect(p.shots).toEqual([]);
    expect(p.fullLog.length).toBe(0);
    expect(p.refused.map((r) => r.why)).toEqual([
      'a link, not followed',
      'a link, not followed',
      'not a plain file',
    ]);
    expect(p.counts).toEqual({ passed: 1, failed: 0, skipped: 0 });
  });
  it('paths that leave the folder, odd names and duplicates are refused', () => {
    const p = parse(
      tarEntry('../counts.json', Buffer.from('{}')),
      tarEntry('/etc/passwd', Buffer.from('x')),
      tarEntry('shots/../x.png', png()),
      tarEntry('shots/a/b.png', png()),
      tarEntry('other.txt', Buffer.from('x')),
      tarEntry('shots/a.png', png()),
      tarEntry('shots/a.png', png()),
    );
    expect(p.shots).toHaveLength(1);
    expect(p.refused).toHaveLength(6);
  });
  it('counts that are not numbers or have more keys are refused', () => {
    expect(
      parse(tarEntry('counts.json', Buffer.from('{"passed":-1,"failed":0,"skipped":0}'))).counts,
    ).toBeNull();
    expect(
      parse(tarEntry('counts.json', Buffer.from('{"passed":1,"failed":0,"skipped":0,"x":1}'))).counts,
    ).toBeNull();
    expect(
      parse(tarEntry('counts.json', Buffer.from('{"passed":"1","failed":0,"skipped":0}'))).counts,
    ).toBeNull();
  });
  it('too many pictures and too large a picture are cut', () => {
    const many = Array.from({ length: RESULT_CAPS.shots + 5 }, (_, i) => tarEntry(`shots/s${i}.png`, png()));
    const p = parseResultStream(Buffer.concat([...many, TAR_END]));
    expect(p.shots).toHaveLength(RESULT_CAPS.shots);
    expect(p.refused.some((r) => r.why === 'too many pictures')).toBe(true);
    const big = parse(tarEntry('shots/big.png', Buffer.alloc(RESULT_CAPS.shotBytes + 1, 1)));
    expect(big.shots).toEqual([]);
    expect(big.refused[0]?.why).toBe('larger than allowed');
  });
  it('too many entries stop the reading', () => {
    const many = Array.from({ length: RESULT_CAPS.entries + 5 }, (_, i) =>
      tarEntry(`shots/s${i}.png`, Buffer.from('x')),
    );
    expect(parseResultStream(Buffer.concat([...many, TAR_END])).streamError).toMatch(/too many/);
  });
  it('a broken or cut stream gives an error, not a crash', () => {
    expect(parseResultStream(Buffer.from('garbage'.repeat(200))).streamError).toBeTruthy();
    const cut = Buffer.concat([tarEntry('full.log', Buffer.alloc(5000, 65))]).subarray(0, 700);
    expect(parseResultStream(cut).streamError).toBeTruthy();
  });
  it('a very large log is cut in the short log, errors first, long lines cut', () => {
    const lines = [
      'x'.repeat(5000),
      ...Array.from({ length: 50_000 }, (_, i) => `noise ${i}`),
      'error: the real problem',
    ];
    const short = shortLog(Buffer.from(lines.join('\n')));
    expect(Buffer.byteLength(short)).toBeLessThanOrEqual(RESULT_CAPS.shortLogBytes);
    expect(short.startsWith('== errors ==\nerror: the real problem')).toBe(true);
    expect(short).not.toContain('x'.repeat(3000));
  });
  it('writes only its own files into a new folder and refuses to write through a link', () => {
    const d = tmp();
    const p = parse(tarEntry('shots/a.png', png()), tarEntry('full.log', Buffer.from('error: x\n')), counts);
    const res = writeResultFolder(join(d, 'r'), p, {
      run: 'r',
      kind: 'build',
      commit: SHA,
      state: 'passed',
      reason: null,
      startedAt: '',
      endedAt: '',
      seconds: 1,
      sourceBytes: 1,
      leftOut: [],
      reset: 'done',
    });
    expect(readdirSync(join(d, 'r')).sort()).toEqual(['log.txt', 'result.json', 'shots']);
    expect(res.shots[0]?.file).toBe('shots/01-a.png');
    for (const f of ['log.txt', 'result.json', 'shots/01-a.png'])
      expect(lstatSync(join(d, 'r', f)).isFile()).toBe(true);
    expect(() => writeResultFolder(join(d, 'r'), p, {} as never)).toThrow();
  });
});

describe('the source archive (T3)', () => {
  const head = tarEntry('pax_global_header', Buffer.from(`52 comment=${SHA}\n`), 'g');
  const check = (...e: Buffer[]) => checkSourceTar(Buffer.concat([head, ...e, TAR_END]), SHA, 'ios', 1 << 20);
  it('accepts plain files and folders', () => {
    expect(() =>
      check(tarEntry('ios/', Buffer.alloc(0), '5'), tarEntry('ios/a.swift', Buffer.from('x'))),
    ).not.toThrow();
  });
  it.each([
    ['an entry outside the project folder', tarEntry('other/a', Buffer.from('x'))],
    ['a link that leaves', tarEntry('ios/l', Buffer.alloc(0), '2', '../../etc')],
    ['an absolute link', tarEntry('ios/l', Buffer.alloc(0), '2', '/etc')],
    ['a path with ..', tarEntry('ios/../x', Buffer.from('x'))],
    ['a key file', tarEntry('ios/dev.p12', Buffer.from('x'))],
    ['an env file', tarEntry('ios/.env.local', Buffer.from('x'))],
    ['a device entry', tarEntry('ios/dev', Buffer.alloc(0), '3')],
  ])('refuses %s', (_n, e) => expect(() => check(e)).toThrow(SourceError));
  it('refuses an archive made for another commit', () => {
    expect(() =>
      checkSourceTar(
        Buffer.concat([
          tarEntry('pax_global_header', Buffer.from(`52 comment=${'b'.repeat(40)}\n`), 'g'),
          TAR_END,
        ]),
        SHA,
        'ios',
        1 << 20,
      ),
    ).toThrow(/not for this commit/);
  });
  it('allows a link that stays inside', () => {
    expect(() => check(tarEntry('ios/l', Buffer.alloc(0), '2', 'a/b'))).not.toThrow();
  });
});

describe('the Seatbelt profile (card point c)', () => {
  const text = macAppleBuildProfile({
    home: '/Library/GuildwiseApple/people/1/home',
    appleRoot: '/Library/GuildwiseApple',
    runnerHomes: ['/private/var/alice'],
  });
  it('is exactly the loose profile', () => {
    expect(text).toBe(
      [
        '(version 1)',
        '(allow default)',
        '(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/Library/GuildwiseApple") (subpath "/private/var/alice"))',
        '(allow file-read* (subpath "/Library/GuildwiseApple/people/1/home"))',
        '(deny file-write*)',
        '(allow file-write* (subpath "/Library/GuildwiseApple/people/1/home") (subpath "/private/var/folders") (subpath "/dev"))',
        '(deny file-write* (subpath "/Library/GuildwiseApple/people/1/home/Library/LaunchAgents"))',
        '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name-regex #"^com\\.apple\\.CoreDevice\\.") (global-name "com.apple.usbmuxd"))',
        '(deny network-outbound)',
        '(allow network-outbound (remote ip "localhost:*") (remote unix-socket))',
        '(deny network-outbound (remote unix-socket (path-literal "/private/var/run/usbmuxd")))',
        '',
      ].join('\n'),
    );
  });
  it('refuses a path that could break out of the quotes', () => {
    expect(() => macAppleBuildProfile({ home: '/x"y', appleRoot: '/a', runnerHomes: [] })).toThrow();
    expect(() => macAppleBuildProfile({ home: '/a/../b', appleRoot: '/a', runnerHomes: [] })).toThrow();
    expect(() =>
      macAppleBuildProfile({ home: '/a', appleRoot: '/a', runnerHomes: ['/x)(allow default)'] }),
    ).toThrow();
  });
});

it('no text in the Apple build files names a real person, computer or address (T16)', () => {
  const files = [
    ...readdirSync(join(import.meta.dirname, '../../src/apple')).map((f) =>
      join(import.meta.dirname, '../../src/apple', f),
    ),
    join(import.meta.dirname, '../../src/box/macos-apple-profile.ts'),
    join(import.meta.dirname, '../../../../docs/APPLE-BUILDS.md'),
    ...readdirSync(import.meta.dirname)
      .filter((f) => f !== 'modules.test.ts')
      .map((f) => join(import.meta.dirname, f)),
  ];
  for (const f of files) {
    if (!existsSync(f)) continue;
    const t = readFileSync(f, 'utf8');
    expect(t, f).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    expect(t, f).not.toMatch(/@[a-z0-9-]+\.(com|net|org|io)\b/i);
    expect(t, f).not.toMatch(/\b[\w-]+\.local\b/);
  }
  void mkdirSync;
  void writeFileSync;
});
