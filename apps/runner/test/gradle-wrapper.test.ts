import { createHash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { checkTools } from '../src/toolchain/ensure.ts';
import { type ExecOptions, type Executor, realExecutor } from '../src/toolchain/exec.ts';
import {
  findWrappers,
  GRADLE_WRAPPER_TOOL_ID,
  gradleWrapperUserInstall,
  parseProperties,
  placeWrapperDist,
  probeWrappers,
  readWrapper,
  recheckWrappers,
  verifyWrapperDist,
  type WrapperHome,
  wrapperDistHash,
  wrapperParams,
  zipNamesRefusal,
} from '../src/toolchain/gradle-wrapper.ts';
import { STACKS, TOOLS } from '../src/toolchain/stacks.ts';
import type { Detection, RepoView } from '../src/toolchain/types.ts';
import { createUserInstaller, type UserInstallDeps } from '../src/toolchain/user-install.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const BIN = 'https://services.gradle.org/distributions/gradle-8.7-bin.zip';
const ALL = 'https://services.gradle.org/distributions/gradle-8.7-all.zip';
const BIN_HASH = 'bhs2wmbdwecv87pi65oeuq5iu';
const ALL_HASH = 'aan3ydargesu18aqyqjwhr3pc';

const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

/** A stored zip; `mode` per entry (a link: 0o120777 with the target as data). */
function zipball(files: Record<string, string>, modes: Record<string, number> = {}): string {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const n = Buffer.from(name);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(0x031e, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(((modes[name] ?? 0o100755) << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data);
    centrals.push(ch, n);
    offset += lh.length + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  const out = join(tmp('aom-gw-arc-'), 'd.zip');
  writeFileSync(out, Buffer.concat([...locals, cd, end]));
  return out;
}

const distZip = (version = '8.7', extra = ''): string =>
  zipball({
    [`gradle-${version}/bin/gradle`]: '#!/bin/sh\necho gradle\n',
    [`gradle-${version}/lib/gradle-launcher-${version}.jar`]: `jar ${version} ${extra}`,
  });

/** A pretend internet with request counters. */
function net() {
  const texts = new Map<string, string>();
  const files = new Map<string, string>();
  const fetched: string[] = [];
  const downloads: string[] = [];
  return {
    texts,
    files,
    fetched,
    downloads,
    requests: () => fetched.length + downloads.length,
    serve(url: string, zip: string, published = sha256(zip)) {
      files.set(url, zip);
      texts.set(`${url}.sha256`, `${published}\n`);
    },
    fetchText: async (url: string) => {
      fetched.push(url);
      const t = texts.get(url);
      if (t === undefined) throw new Error(`no fixture for ${url}`);
      return t;
    },
    download: async (url: string, dest: string) => {
      downloads.push(url);
      const f = files.get(url);
      if (!f) throw new Error(`no fixture for ${url}`);
      copyFileSync(f, dest);
    },
  };
}

const unzipOnly: Executor = {
  async run(cmd: string, args: string[], opts?: ExecOptions) {
    if (cmd === '/usr/bin/unzip') return realExecutor.run(cmd, args, opts);
    return { exitCode: 1, stdout: '', stderr: 'not found' };
  },
};

function setup() {
  const home = tmp('aom-gw-home-');
  const where: WrapperHome = {
    userHome: join(home, 'cache', 'gradle'),
    stateDir: join(home, 'gradle-wrapper'),
  };
  const n = net();
  const deps: UserInstallDeps = {
    fetchText: n.fetchText,
    download: n.download,
    exec: unzipOnly,
    home: () => home,
    accountHome: () => home,
    uid: () => 1000,
    platform: 'linux',
    arch: 'x64',
  };
  const installer = createUserInstaller(deps);
  const install = (params: Record<string, string | undefined>) =>
    installer.install(GRADLE_WRAPPER_TOOL_ID, gradleWrapperUserInstall(where), params, () => {});
  return { home, where, n, deps, install };
}

const props = (url: string, extra = ''): string =>
  `distributionBase=GRADLE_USER_HOME\ndistributionPath=wrapper/dists\ndistributionUrl=${url.replace(/:/g, '\\:')}\nzipStoreBase=GRADLE_USER_HOME\nzipStorePath=wrapper/dists\n${extra}`;

function repo(files: Record<string, string>): RepoView {
  return {
    files: Object.keys(files),
    read: (rel, max) => {
      const t = files[rel];
      return t === undefined ? null : max !== undefined ? t.slice(0, max) : t;
    },
    platform: 'linux',
  };
}

const rootRepo = (url: string, extra = '') =>
  repo({
    'settings.gradle': "rootProject.name = 'x'",
    'build.gradle': '',
    gradlew: '#!/bin/sh',
    'gradle/wrapper/gradle-wrapper.properties': props(url, extra),
  });

const distDir = (where: WrapperHome, name: string, hash: string) =>
  join(where.userHome, 'wrapper', 'dists', name, hash);

// ------------------------------------------------------------------------------------------------ reading

describe('gradle-wrapper.properties is read as data', () => {
  it('handles the escaped colon, continuation lines, unicode escapes and comments; the last value counts', () => {
    const p = parseProperties(
      '# comment\n! also\ndistributionUrl=https\\://services.gradle.org/dist\\\n   ributions/gradle-8.7-bin.zip\nkey : v\\u0041\nkey=last\nspaced\\ key = x\n',
    );
    expect(p.get('distributionUrl')).toBe(BIN);
    expect(p.get('key')).toBe('last');
    expect(p.get('spaced key')).toBe('x');
    expect(p.has('# comment')).toBe(false);
  });

  it('computes the hash folder the wrapper uses (md5 in base 36)', () => {
    expect(wrapperDistHash(BIN)).toBe(BIN_HASH);
    expect(wrapperDistHash(ALL)).toBe(ALL_HASH);
    expect(wrapperDistHash('https://services.gradle.org/distributions/gradle-8.5-bin.zip')).toBe(
      '5t9huq95ubn472n8rpzujfbqh',
    );
    expect(wrapperDistHash('https://services.gradle.org/distributions/gradle-7.6-bin.zip')).toBe(
      '9l9tetv7ltxvx3i8an4pb86ye',
    );
    expect(wrapperDistHash('https://services.gradle.org/distributions/gradle-8.10.2-bin.zip')).toBe(
      'a04bxjujx95o3nb99gddekhwo',
    );
  });

  it('accepts strict versions with rc and milestone suffixes', () => {
    for (const v of ['8.7', '8.10.2', '8.11-rc-1', '9.0-milestone-2']) {
      const r = readWrapper('', props(`https://services.gradle.org/distributions/gradle-${v}-bin.zip`), true);
      expect(r && 'dist' in r ? r.dist.version : r).toBe(v);
    }
  });

  it.each([
    [
      'https://example.com/gradle-8.7-bin.zip',
      'from example.com; only services.gradle.org/distributions is fetched',
    ],
    ['http://services.gradle.org/distributions/gradle-8.7-bin.zip', 'an http:// address'],
    ['https://services.gradle.org:8443/distributions/gradle-8.7-bin.zip', 'names a port (:8443)'],
    ['https://user:pw@services.gradle.org/distributions/gradle-8.7-bin.zip', 'user name or password'],
    ['https://services.gradle.org/distributions/gradle-8.7-bin.zip?x=1', 'query or fragment'],
    ['https://services.gradle.org/distributions/gradle-8.7-bin.zip#f', 'query or fragment'],
    ['https://services.gradle.org/distributions/../x/gradle-8.7-bin.zip', "'..' or an encoded character"],
    ['https://services.gradle.org/distributions/%2e%2e/gradle-8.7-bin.zip', "'..' or an encoded character"],
    ['https://services.gradle.org/distributions%2fgradle-8.7-bin.zip', "'..' or an encoded character"],
    ['https://services.gradle.org/distributions/gradle-8.7-src.zip', 'asks for gradle-8.7-src.zip, not'],
    ['https://services.gradle.org/other/gradle-8.7-bin.zip', 'not gradle-<version>-bin.zip or -all.zip'],
    ['https://services.gradle.org/distributions/gradle-8.7;x-bin.zip', 'not a plain Gradle version'],
    ['https://services.gradle.org/distributions/gradle-8-bin.zip', 'Gradle version "8"'],
  ])('refuses %s with a plain reason and fetches nothing', async (url, reason) => {
    const r = readWrapper('', props(url), true);
    expect(r && 'refused' in r ? r.refused : r).toContain(reason);
    expect(r && 'refused' in r ? r.refused : '').toMatch(/^gradle\/wrapper\/gradle-wrapper\.properties: /);
    const { n, install } = setup();
    const params = wrapperParams(rootRepo(url));
    expect(params.gradleWrappers).toBeUndefined();
    const res = await install(params);
    expect(res?.ok).toBe(false);
    expect(n.requests()).toBe(0);
    const row = TOOLS[GRADLE_WRAPPER_TOOL_ID]?.undetermined?.(params);
    expect(row?.status).toBe('failed');
    expect(row?.detail).toContain(reason);
  });

  it('refuses a moved store, a bad sum and a missing url; gradlew without properties is no wrapper to set up', () => {
    const why = (text: string | null, gradlew = true) => {
      const r = readWrapper('', text, gradlew);
      return r && 'refused' in r ? r.refused : r;
    };
    expect(
      why(props(BIN).replace('distributionBase=GRADLE_USER_HOME', 'distributionBase=PROJECT')),
    ).toContain('only GRADLE_USER_HOME/wrapper/dists is set up');
    expect(why(props(BIN, 'distributionSha256Sum=xyz\n'))).toContain('is not a sha256');
    expect(why('distributionBase=GRADLE_USER_HOME\n')).toContain('there is no distributionUrl');
    expect(why(null)).toBeNull();
    expect(wrapperParams(repo({ 'build.gradle': '', gradlew: '' }))).toEqual({});
    expect(why(`${props(BIN)}#${'x'.repeat(70 * 1024)}`)).toContain('larger than 64 KiB');
    expect(why(props(BIN), false)).toBeNull();
  });

  it('finds the wrapper at the root and in a Gradle project subfolder', () => {
    const root = findWrappers(rootRepo(BIN));
    expect(root.map((r) => ('dist' in r ? [r.dist.dir, r.dist.distName, r.dist.hash] : r))).toEqual([
      ['', 'gradle-8.7-bin', BIN_HASH],
    ]);
    const sub = findWrappers(
      repo({
        'android/settings.gradle.kts': 'include(":app")',
        'android/app/build.gradle.kts': 'plugins { id("com.android.application") }',
        'android/gradlew': '#!/bin/sh',
        'android/gradle/wrapper/gradle-wrapper.properties': props(ALL),
      }),
    );
    expect(sub.map((r) => ('dist' in r ? [r.dist.dir, r.dist.distName, r.dist.hash] : r))).toEqual([
      ['android', 'gradle-8.7-all', ALL_HASH],
    ]);
  });
});

// ------------------------------------------------------------------------------------------------ stack table

describe('the wrapper is a tool of the gradle and android stacks', () => {
  const gradle = STACKS.find((s) => s.id === 'gradle');
  const android = STACKS.find((s) => s.id === 'android');

  it('a root wrapper asks for jdk and gradle-wrapper, not the pinned gradle; no wrapper still asks for gradle', () => {
    const d = gradle?.detect(rootRepo(BIN)) as Detection;
    expect(gradle?.tools(d, 'linux')).toEqual(['jdk', GRADLE_WRAPPER_TOOL_ID]);
    const plain = gradle?.detect(repo({ 'build.gradle': '' })) as Detection;
    expect(gradle?.tools(plain, 'linux')).toEqual(['jdk', 'gradle']);
  });

  it('an Android project with a subfolder wrapper lists the wrapper tool', () => {
    const d = android?.detect(
      repo({
        'android/settings.gradle': "include ':app'",
        'android/app/build.gradle': "plugins { id 'com.android.application' }\nandroid { compileSdk 34 }",
        'android/gradlew': '#!/bin/sh',
        'android/gradle/wrapper/gradle-wrapper.properties': props(ALL),
      }),
    ) as Detection;
    expect(android?.tools(d, 'linux')).toContain(GRADLE_WRAPPER_TOOL_ID);
    expect(JSON.parse(d.params.gradleWrappers ?? '[]')).toEqual([{ dir: 'android', url: ALL }]);
  });

  it('the check lists the wrapper: not ready before, ready after; both repositories’ wrappers are merged', async () => {
    const { where, n, install } = setup();
    const v85 = 'https://services.gradle.org/distributions/gradle-8.5-bin.zip';
    n.serve(BIN, distZip());
    n.serve(v85, distZip('8.5'));
    const a: Detection = {
      id: 'gradle',
      name: 'G',
      evidence: 'x',
      params: { wrapper: '1', ...wrapperParams(rootRepo(BIN)) },
    };
    const b: Detection = {
      id: 'gradle',
      name: 'G',
      evidence: 'x',
      params: { wrapper: '1', ...wrapperParams(rootRepo(v85)) },
    };
    const deps = {
      exec: { run: async () => ({ exitCode: 1, stdout: '', stderr: 'not found' }) },
      platform: 'linux' as const,
      findRepo: async () => undefined,
      gradleWrapper: where,
    };
    const before = await checkTools([a, b], deps);
    expect(before.map((t) => [t.id, t.state])).toEqual([
      ['jdk', 'missing'],
      [GRADLE_WRAPPER_TOOL_ID, 'missing'],
    ]);
    expect(before[1]?.note).toContain('gradle-8.7-bin is not set up yet');
    expect(before[1]?.note).toContain('gradle-8.5-bin is not set up yet');
    const merged = {
      gradleWrappers: JSON.stringify([
        { dir: '', url: BIN },
        { dir: '', url: v85 },
      ]),
    };
    expect((await install(merged))?.ok).toBe(true);
    const after = await checkTools([a, b], deps);
    expect(after[1]).toMatchObject({ state: 'present', version: '8.7, 8.5' });
    // the JDK is its own row: without it the project is not ready
    expect(after[0]?.state).toBe('missing');
    // without the runner's cache the row is never ready
    expect((await checkTools([a], { ...deps, gradleWrapper: undefined }))[1]?.note).toContain(
      'no runner Gradle cache',
    );
  });
});

// ------------------------------------------------------------------------------------------------ set-up

describe('the distribution is set up in the wrapper layout', () => {
  it('root -bin: hash folder, one unpacked folder, the zip and .ok; ready; a second run makes no request', async () => {
    const { where, n, install } = setup();
    n.serve(BIN, distZip());
    const params = wrapperParams(rootRepo(BIN));
    const res = await install(params);
    expect(res).toMatchObject({ ok: true });
    const h = distDir(where, 'gradle-8.7-bin', BIN_HASH);
    expect(readdirSync(h).sort()).toEqual(['gradle-8.7', 'gradle-8.7-bin.zip', 'gradle-8.7-bin.zip.ok']);
    expect(readFileSync(join(h, 'gradle-8.7', 'bin', 'gradle'), 'utf8')).toContain('echo gradle');
    expect(readdirSync(join(where.userHome, 'wrapper', 'dists', 'gradle-8.7-bin'))).toEqual([BIN_HASH]);
    expect(await probeWrappers(params, where)).toEqual({ ok: true, version: '8.7', output: '' });
    const count = n.requests();
    expect((await install(params))?.ok).toBe(true);
    expect(await recheckWrappers(rootRepo(BIN), where, () => {})).toBeNull();
    expect(n.requests()).toBe(count);
  });

  it('subfolder -all goes into its own hash folder', async () => {
    const { where, n, install } = setup();
    n.serve(ALL, distZip('8.7', 'all'));
    const r = repo({
      'android/settings.gradle': "include ':app'",
      'android/gradlew': '#!/bin/sh',
      'android/gradle/wrapper/gradle-wrapper.properties': props(ALL),
    });
    expect((await install(wrapperParams(r)))?.ok).toBe(true);
    const h = distDir(where, 'gradle-8.7-all', ALL_HASH);
    expect(readdirSync(h).sort()).toEqual(['gradle-8.7', 'gradle-8.7-all.zip', 'gradle-8.7-all.zip.ok']);
  });

  it('a file that differs from the published sha256 is refused, naming both values, and nothing is kept', async () => {
    const { where, n, install } = setup();
    const good = distZip();
    n.serve(BIN, distZip('8.7', 'changed'), sha256(good));
    const res = await install(wrapperParams(rootRepo(BIN)));
    expect(res?.ok).toBe(false);
    expect(res?.detail).toContain('checksum mismatch');
    expect(res?.detail).toContain(sha256(good));
    expect(res?.detail).toContain(`${BIN}.sha256`);
    expect(readdirSync(join(where.userHome, 'wrapper', 'dists', 'gradle-8.7-bin'))).toEqual([]);
  });

  it('distributionSha256Sum different from the published sum: refused before any download, both values named', async () => {
    const { n, install } = setup();
    const zip = distZip();
    n.serve(BIN, zip);
    const wrong = 'a'.repeat(64);
    const res = await install(wrapperParams(rootRepo(BIN, `distributionSha256Sum=${wrong}\n`)));
    expect(res?.ok).toBe(false);
    expect(res?.detail).toContain(`distributionSha256Sum ${wrong}`);
    expect(res?.detail).toContain(`Gradle publishes ${sha256(zip)}`);
    expect(n.downloads).toEqual([]);
  });

  it('distributionSha256Sum equal to the published sum but the served bytes differ: refused with both values', async () => {
    const { where, n, install } = setup();
    const good = distZip();
    n.serve(BIN, distZip('8.7', 'evil'), sha256(good));
    const res = await install(wrapperParams(rootRepo(BIN, `distributionSha256Sum=${sha256(good)}\n`)));
    expect(res?.ok).toBe(false);
    expect(res?.detail).toContain(sha256(good));
    expect(existsSync(distDir(where, 'gradle-8.7-bin', BIN_HASH))).toBe(false);
  });

  it('an interrupted download, a leftover work folder, a copy without a record and a failed unpack are redone', async () => {
    const { where, n, install, deps } = setup();
    const zip = distZip();
    n.serve(BIN, zip);
    const params = wrapperParams(rootRepo(BIN));
    const parent = join(where.userHome, 'wrapper', 'dists', 'gradle-8.7-bin');
    // (a) the download dies part-way
    const broken = createUserInstaller({
      ...deps,
      download: async (_u, dest) => {
        writeFileSync(dest, 'half');
        throw new Error('connection reset');
      },
    });
    const r1 = await broken.install(
      GRADLE_WRAPPER_TOOL_ID,
      gradleWrapperUserInstall(where),
      params,
      () => {},
    );
    expect(r1?.ok).toBe(false);
    expect(readdirSync(parent)).toEqual([]);
    // (b) a killed run left its work folder (and a half copy with .ok inside it)
    const partial = join(parent, `.${BIN_HASH}.partial-1-x`);
    mkdirSync(join(partial, 'gradle-8.7'), { recursive: true });
    writeFileSync(join(partial, 'gradle-8.7-bin.zip.ok'), '');
    expect(await probeWrappers(params, where)).toMatchObject({
      ok: false,
      output: expect.stringContaining('unfinished copy'),
    });
    // (c) a copy with .ok but no record (killed between the rename and the record)
    const h = join(parent, BIN_HASH);
    mkdirSync(join(h, 'gradle-8.7'), { recursive: true });
    writeFileSync(join(h, 'gradle-8.7-bin.zip.ok'), '');
    expect((await probeWrappers(params, where)).ok).toBe(false);
    expect((await install(params))?.ok).toBe(true);
    expect(readdirSync(parent)).toEqual([BIN_HASH]);
    expect((await probeWrappers(params, where)).ok).toBe(true);
    // (d) an unpack that fails leaves nothing
    const { where: w2, n: n2, install: i2 } = setup();
    const notZip = join(tmp('aom-gw-bad-'), 'x.zip');
    writeFileSync(notZip, 'not a zip');
    n2.serve(BIN, notZip);
    const r4 = await i2(params);
    expect(r4?.ok).toBe(false);
    expect(readdirSync(join(w2.userHome, 'wrapper', 'dists', 'gradle-8.7-bin'))).toEqual([]);
  });

  it('refuses zip entries with .. or an absolute path, and a link entry', async () => {
    expect(zipNamesRefusal(['gradle-8.7/bin/gradle'], '8.7')).toBeNull();
    expect(zipNamesRefusal(['gradle-8.7/../evil'], '8.7')).toContain('outside gradle-8.7/');
    expect(zipNamesRefusal(['/etc/passwd'], '8.7')).toContain('outside');
    expect(zipNamesRefusal(['other/x'], '8.7')).toContain('outside');
    expect(zipNamesRefusal([], '8.7')).toContain('empty');
    const { where, n, install } = setup();
    n.serve(BIN, zipball({ 'gradle-8.7/bin/gradle': 'x', 'gradle-8.7/../../evil': 'x' }));
    const r = await install(wrapperParams(rootRepo(BIN)));
    expect(r?.detail).toContain('outside gradle-8.7/');
    const link = setup();
    link.n.serve(
      BIN,
      zipball({ 'gradle-8.7/bin/gradle': 'x', 'gradle-8.7/lib/l': '/etc' }, { 'gradle-8.7/lib/l': 0o120777 }),
    );
    const r2 = await link.install(wrapperParams(rootRepo(BIN)));
    expect(r2?.detail).toContain('link or special file');
    expect(existsSync(distDir(where, 'gradle-8.7-bin', BIN_HASH))).toBe(false);
    expect(existsSync(distDir(link.where, 'gradle-8.7-bin', BIN_HASH))).toBe(false);
  });

  it('refuses a plan whose hash folder does not match its address', async () => {
    const { where, deps } = setup();
    await expect(
      placeWrapperDist(
        {
          url: BIN,
          checksum: { algo: 'sha256', hex: 'a'.repeat(64) },
          format: 'zip',
          tool: GRADLE_WRAPPER_TOOL_ID,
          version: 'gradle-8.7-bin',
          wrapper: { ...where, dir: '', distName: 'gradle-8.7-bin', hash: 'elsewhere' },
        },
        deps,
        () => {},
      ),
    ).rejects.toThrow(/does not match its address/);
  });
});

// ------------------------------------------------------------------------------------------------ tampering

describe('shift start: a changed copy is found and fetched again', () => {
  it('a changed jar, an extra folder, a replaced zip and a linked folder all fail; the recorded one is fetched again', async () => {
    const { where, n, install, deps } = setup();
    n.serve(BIN, distZip());
    const r = rootRepo(BIN);
    const params = wrapperParams(r);
    expect((await install(params))?.ok).toBe(true);
    const h = distDir(where, 'gradle-8.7-bin', BIN_HASH);
    const d = findWrappers(r)[0];
    if (!d || !('dist' in d)) throw new Error('no dist');
    // the wrapper's own lock file is fine
    writeFileSync(join(h, 'gradle-8.7-bin.zip.lck'), '');
    expect((await verifyWrapperDist(d.dist, where)).ok).toBe(true);

    const tampers: Array<() => void> = [
      () => appendFileSync(join(h, 'gradle-8.7', 'lib', 'gradle-launcher-8.7.jar'), 'x'),
      () => mkdirSync(join(h, 'extra')),
      () => appendFileSync(join(h, 'gradle-8.7-bin.zip'), 'x'),
      () => {
        const elsewhere = tmp('aom-gw-else-');
        rmSync(join(where.userHome, 'wrapper', 'dists', 'gradle-8.7-bin'), { recursive: true });
        mkdirSync(join(elsewhere, BIN_HASH), { recursive: true });
        symlinkSync(elsewhere, join(where.userHome, 'wrapper', 'dists', 'gradle-8.7-bin'));
      },
    ];
    for (const [i, tamper] of tampers.entries()) {
      tamper();
      const v = await verifyWrapperDist(d.dist, where);
      expect(v.ok, `tamper ${i}`).toBe(false);
      if (i === 3) {
        // a link in the path is never followed or replaced: refused and named
        const note = await recheckWrappers(r, where, () => {}, deps);
        expect(note).toContain('could not be set up again');
        continue;
      }
      expect(v.ok ? '' : v.reason).toContain('was changed after the runner put it in place');
      const before = n.downloads.length;
      expect(await recheckWrappers(r, where, () => {}, deps)).toBeNull();
      expect(n.downloads.length).toBe(before + 1);
      expect((await verifyWrapperDist(d.dist, where)).ok).toBe(true);
    }
  });

  it('a version never set up is not fetched at shift start: the agent is told instead', async () => {
    const { where, n, deps } = setup();
    n.serve(BIN, distZip());
    const note = await recheckWrappers(rootRepo(BIN), where, () => {}, deps);
    expect(note).toContain('gradle-8.7-bin is not set up on this computer');
    expect(n.requests()).toBe(0);
    const refused = await recheckWrappers(
      rootRepo('https://example.com/gradle-8.7-bin.zip'),
      where,
      () => {},
      deps,
    );
    expect(refused).toContain('example.com');
    expect(n.requests()).toBe(0);
  });
});
