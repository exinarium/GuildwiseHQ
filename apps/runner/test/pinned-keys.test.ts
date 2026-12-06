import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gateCommand } from '../src/policy/gate.ts';
import { DEFAULT_POLICY, PolicySchema } from '../src/policy/schema.ts';
import {
  allPrefixes,
  checkFetchUrl,
  covers,
  fetchAllowHosts,
  isTrustPath,
  loadPinnedKeys,
  mirrorAllowHosts,
  parsePinnedList,
  pickKeys,
  refuseTrustWrites,
} from '../src/toolchain/pinned-keys.ts';

const MINISIGN_PUB = 'RWRZaBRymyY6wdg0yjZ6gr6g+jA1COvQFbgKrPy4kldJPDz2tbAt+awo';
const FFMPEG = {
  name: 'ffmpeg-release',
  type: 'openpgp',
  fingerprint: 'fcf9 86ea 15e6 e293 a564 4f10 b432 2f04 d676 58d8',
  keyUrl: 'https://ffmpeg.org/ffmpeg-devel.asc',
  prefixes: ['https://ffmpeg.org/releases/'],
};
const MINI = {
  name: 'example-tool',
  type: 'minisign',
  keyId: 'c13a269b72146859',
  publicKey: MINISIGN_PUB,
  prefixes: ['https://downloads.example.org/tool/'],
};
const list = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, keys: [FFMPEG, MINI], ...over });

describe('the pinned-key list', () => {
  it('parses a valid list and normalises the fingerprint and key id', () => {
    const r = parsePinnedList(list());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.list.keys[0]).toMatchObject({ fingerprint: 'FCF986EA15E6E293A5644F10B4322F04D67658D8' });
    expect(r.list.keys[1]).toMatchObject({ keyId: 'C13A269B72146859' });
    expect(fetchAllowHosts(r.list).sort()).toEqual(['downloads.example.org', 'ffmpeg.org']);
  });

  it('mirrorSources is optional, parses with the prefix rules, and joins only the two-source allow-list', () => {
    const none = parsePinnedList(list());
    expect(none.ok && none.list.mirrorSources).toEqual([]);
    const MIRROR = {
      name: 'chrome-for-testing',
      prefixes: ['https://cdn.example.net/builds/cft/', 'https://storage.example.com/cft-public/'],
      source: 'two hosts of the same publisher',
    };
    const r = parsePinnedList(list({ mirrorSources: [MIRROR] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.list.mirrorSources).toEqual([MIRROR]);
    expect(fetchAllowHosts(r.list).sort()).toEqual(['downloads.example.org', 'ffmpeg.org']);
    expect(mirrorAllowHosts(r.list).sort()).toEqual([
      'cdn.example.net',
      'downloads.example.org',
      'ffmpeg.org',
      'storage.example.com',
    ]);
    expect(allPrefixes(r.list)).toEqual([
      'https://ffmpeg.org/releases/',
      'https://downloads.example.org/tool/',
      ...MIRROR.prefixes,
    ]);
    for (const prefixes of [['http://cdn.example.net/x/'], ['https://cdn.example.net/x'], []])
      expect(parsePinnedList(list({ mirrorSources: [{ name: 'm', prefixes }] })).ok).toBe(false);
    expect(parsePinnedList(list({ mirrorSources: [{ ...MIRROR, extra: 1 }] })).ok).toBe(false);
    const dup = parsePinnedList(list({ mirrorSources: [{ ...MIRROR, name: 'ffmpeg-release' }] }));
    expect(dup.ok).toBe(false);
    const dup2 = parsePinnedList(
      list({
        checksumSources: [{ name: 'same', prefixes: ['https://a.example/x/'] }],
        mirrorSources: [{ ...MIRROR, name: 'same' }],
      }),
    );
    expect(dup2.ok).toBe(false);
  });

  it('refuses the whole list when one entry is bad', () => {
    const bad = (k: Record<string, unknown>) => parsePinnedList(list({ keys: [FFMPEG, k] }));
    expect(bad({ ...MINI, keyId: '0000000000000000' }).ok).toBe(false); // keyId does not match the key
    expect(bad({ ...MINI, name: 'ffmpeg-release' }).ok).toBe(false); // name used twice
    expect(bad({ ...MINI, extra: 1 }).ok).toBe(false); // strict
    expect(bad({ ...FFMPEG, name: 'x', fingerprint: 'ABCD' }).ok).toBe(false);
    expect(bad({ ...FFMPEG, name: 'x', keyArmored: 'k' }).ok).toBe(false); // keyUrl and keyArmored
    expect(bad({ ...FFMPEG, name: 'x', keyUrl: undefined }).ok).toBe(false); // neither
    expect(parsePinnedList('{').ok).toBe(false);
    expect(parsePinnedList(JSON.stringify({ version: 2, keys: [] })).ok).toBe(false);
  });

  it.each([
    ['no trailing slash', 'https://ffmpeg.org/releases'],
    ['http', 'http://ffmpeg.org/releases/'],
    ['a port', 'https://ffmpeg.org:8443/releases/'],
    ['user info', 'https://u:p@ffmpeg.org/releases/'],
    ['a query', 'https://ffmpeg.org/releases/?x=1'],
    ['a fragment', 'https://ffmpeg.org/releases/#x'],
    ['a dot segment', 'https://ffmpeg.org/a/../releases/'],
    ['an upper-case host', 'https://FFmpeg.org/releases/'],
    ['an encoded slash', 'https://ffmpeg.org/a%2fb/'],
  ])('refuses a prefix with %s', (_why, prefix) => {
    expect(parsePinnedList(list({ keys: [{ ...FFMPEG, prefixes: [prefix] }] })).ok).toBe(false);
  });

  it('a prefix covers only URLs below it', () => {
    const p = 'https://ffmpeg.org/releases/';
    expect(covers(p, 'https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz')).toBe(true);
    expect(covers(p, 'https://ffmpeg.org/releases-evil/x.tar.xz')).toBe(false);
    expect(covers(p, 'https://ffmpeg.org/releases')).toBe(false);
    expect(covers(p, 'https://ffmpeg.org.evil.test/releases/x')).toBe(false);
    expect(covers(p, 'https://ffmpeg.org/releases/../x')).toBe(false);
    expect(covers(p, 'https://ffmpeg.org/releases/%2e%2e/x')).toBe(false);
    expect(covers(p, 'https://ffmpeg.org/releases/a%2Fb')).toBe(false);
    expect(covers(p, 'https://ffmpeg.org/releases/x?y=1')).toBe(false);
    expect(covers(p, 'https://ffmpeg.org:8443/releases/x')).toBe(false);
    expect(covers(p, 'https://user@ffmpeg.org/releases/x')).toBe(false);
    expect(covers(p, 'http://ffmpeg.org/releases/x')).toBe(false);
  });

  it('checkFetchUrl names why a URL is refused', () => {
    expect(checkFetchUrl('http://ffmpeg.org/x')).toMatchObject({ ok: false });
    expect(checkFetchUrl('ftp://ffmpeg.org/x')).toMatchObject({ ok: false });
    expect(checkFetchUrl('not a url')).toMatchObject({ ok: false });
    expect(checkFetchUrl('https://ffmpeg.org/releases/x.tar.xz')).toMatchObject({ ok: true });
  });

  it('picks the keys that cover every URL, narrowed by --key', () => {
    const r = parsePinnedList(list());
    if (!r.ok) throw new Error('list');
    const file = 'https://ffmpeg.org/releases/a.tar.xz';
    const sig = 'https://ffmpeg.org/releases/a.tar.xz.asc';
    expect(pickKeys(r.list, [file, sig], undefined).map((k) => k.name)).toEqual(['ffmpeg-release']);
    expect(pickKeys(r.list, [file, sig], 'ffmpeg-release')).toHaveLength(1);
    expect(pickKeys(r.list, [file, sig], 'FCF986EA15E6E293A5644F10B4322F04D67658D8')).toHaveLength(1);
    expect(pickKeys(r.list, [file, sig], '0123456789ABCDEF0123456789ABCDEF01234567')).toHaveLength(0);
    expect(pickKeys(r.list, [file, 'https://elsewhere.test/a.asc'], undefined)).toHaveLength(0);
  });
});

describe('loading the list from the vault', () => {
  const vault = () => {
    const dir = mkdtempSync(join(tmpdir(), 'pinned-keys-'));
    mkdirSync(join(dir, 'projects', 'gwp', 'trust'), { recursive: true });
    return dir;
  };

  it('reads trust/pinned-keys.json of the project folder', () => {
    const dir = vault();
    writeFileSync(join(dir, 'projects/gwp/trust/pinned-keys.json'), list());
    expect(loadPinnedKeys(dir, 'projects/gwp').ok).toBe(true);
  });

  it('says plainly when the list is missing, invalid, too large or a link', () => {
    const dir = vault();
    const missing = loadPinnedKeys(dir, 'projects/gwp');
    expect(missing).toMatchObject({ ok: false });
    expect(!missing.ok && missing.reason).toMatch(/no pinned-key list/);
    writeFileSync(join(dir, 'projects/gwp/trust/pinned-keys.json'), '{"version":1,"keys":[{"name":"x"}]}');
    expect(loadPinnedKeys(dir, 'projects/gwp')).toMatchObject({ ok: false });
    writeFileSync(join(dir, 'projects/gwp/trust/pinned-keys.json'), ' '.repeat(300 * 1024));
    const big = loadPinnedKeys(dir, 'projects/gwp');
    expect(!big.ok && big.reason).toMatch(/256 KiB/);
    const other = vault();
    writeFileSync(join(other, 'real.json'), list());
    symlinkSync(join(other, 'real.json'), join(other, 'projects/gwp/trust/pinned-keys.json'));
    const link = loadPinnedKeys(other, 'projects/gwp');
    expect(!link.ok && link.reason).toMatch(/symbolic link/);
    expect(loadPinnedKeys(dir, 'projects/../gwp')).toMatchObject({ ok: false });
  });
});

describe('a shift cannot change the list through the vault', () => {
  const policy = PolicySchema.parse({ ...DEFAULT_POLICY, setupDone: true });
  it('holds every server write that touches trust/ for a local yes', () => {
    expect(
      gateCommand(policy, 'vault.write', { path: 'projects/gwp/trust/pinned-keys.json', content: '{}' }),
    ).toMatchObject({ action: 'hold', kind: 'vault.trust' });
    expect(gateCommand(policy, 'vault.write_file', { path: 'projects/gwp/trust/x' }).action).toBe('hold');
    expect(
      gateCommand(policy, 'vault.move', { from: 'a.json', to: 'projects/gwp/trust/pinned-keys.json' }),
    ).toMatchObject({
      action: 'hold',
      kind: 'vault.trust',
    });
    expect(gateCommand(policy, 'vault.write', { path: 'projects/gwp/notes/trust-model.md' })).toEqual({
      action: 'run',
    });
  });

  it('isTrustPath finds a trust segment in either slash and any case, and nothing else', () => {
    expect(isTrustPath('projects/gwp/trust/pinned-keys.json')).toBe(true);
    expect(isTrustPath('projects\\gwp\\Trust\\pinned-keys.json')).toBe(true);
    expect(isTrustPath('trust')).toBe(true);
    expect(isTrustPath('projects/gwp//trust//x')).toBe(true);
    expect(isTrustPath('projects/gwp/trusted/x')).toBe(false);
    expect(isTrustPath('projects/gwp/notes/trust-model.md')).toBe(false);
  });

  it("the shift's vault writer refuses any write into trust/ and passes other writes on", async () => {
    const seen: string[] = [];
    const write = refuseTrustWrites(async (cmd: { path: string; content: string }) => {
      seen.push(cmd.path);
      return { written: true };
    });
    await expect(write({ path: 'projects/gwp/trust/pinned-keys.json', content: '{}' })).rejects.toThrow(
      'a shift cannot write into a trust/ folder of the vault',
    );
    await expect(write({ path: 'projects/gwp/TRUST/new.json', content: '{}' })).rejects.toThrow(/trust\//);
    expect(seen).toEqual([]);
    await expect(write({ path: 'projects/gwp/research/n.md', content: 'x' })).resolves.toEqual({
      written: true,
    });
    expect(seen).toEqual(['projects/gwp/research/n.md']);
  });
});
