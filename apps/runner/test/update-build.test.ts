import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerReleaseManifestSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  asideFolder,
  type BuildId,
  decideOffer,
  describeBuild,
  folderVersion,
  readInstalledBuild,
  sha8,
} from '../src/update/build.ts';
import { layoutFor } from '../src/update/layout.ts';
import { addBuild, makeInstall } from './update-helpers.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const build = (version: string, sha256: string, stamp: number | null): BuildId => ({
  version,
  sha256,
  stamp,
});
const offer = (version: string, sha256: string, stamp: number | null, signed = true) => ({
  ...build(version, sha256, stamp),
  signed,
});

describe('decideOffer', () => {
  const installed = build('1.10.2', A, 1000);
  it.each([
    ['same version, same sha: no update', offer('1.10.2', A, 2000), null, 'same_build'],
    ['same version, same sha, newer stamp: no update', offer('1.10.2', A, 9999), null, 'same_build'],
    ['same version, new sha, older stamp: no update', offer('1.10.2', B, 500), null, 'older_stamp'],
    ['same version, new sha, equal stamp: no update', offer('1.10.2', B, 1000), null, 'older_stamp'],
    ['same version, new sha, no stamp: no update', offer('1.10.2', B, null), null, 'no_stamp'],
    [
      'same version, new sha, newer stamp, unsigned: no update',
      offer('1.10.2', B, 2000, false),
      null,
      'unsigned_rebuild',
    ],
    ['lower version with a newer stamp: never a downgrade', offer('1.10.1', B, 9999), null, 'older_version'],
  ])('%s', (_name, o, _x, why) => {
    expect(decideOffer(o, installed, '1.10.2')).toEqual({ update: null, why });
  });

  it('same version, new sha, later signed stamp: a rebuild', () => {
    expect(decideOffer(offer('1.10.2', B, 2000), installed, '1.10.2')).toEqual({ update: 'rebuild' });
  });

  it('a strictly newer version is an update whatever the stamps are', () => {
    expect(decideOffer(offer('1.10.3', B, null), installed, '1.10.2')).toEqual({ update: 'version' });
    expect(decideOffer(offer('1.10.3', B, null, false), null, '1.10.2')).toEqual({ update: 'version' });
  });

  it('never rebuilds when the installed build or its stamp is unknown', () => {
    expect(decideOffer(offer('1.10.2', B, 2000), null, '1.10.2')).toEqual({
      update: null,
      why: 'same_build',
    });
    expect(decideOffer(offer('1.10.2', B, 2000), build('1.10.2', A, null), '1.10.2')).toEqual({
      update: null,
      why: 'installed_stamp_unknown',
    });
  });
});

describe('folder names', () => {
  it('a kept build folder names the same version', () => {
    expect(folderVersion('1.10.2')).toBe('1.10.2');
    expect(folderVersion('1.10.2~a1b2c3d4')).toBe('1.10.2');
    expect(folderVersion('1.10.2-rc.1~a1b2c3d4')).toBe('1.10.2-rc.1');
    expect(folderVersion('current')).toBeNull();
    expect(folderVersion('.update-next-1.10.2-a1b2c3d4')).toBeNull();
    expect(folderVersion('1.10.2~xyz')).toBeNull();
  });

  it('names the kept folder after the first 8 hex of the old build', () => {
    expect(sha8('ABCDEF0123456789'.padEnd(64, '0'))).toBe('abcdef01');
    expect(asideFolder('1.10.2', A)).toBe('1.10.2~aaaaaaaa');
    expect(describeBuild('1.10.2', B)).toBe('1.10.2 (build bbbbbbbb)');
    expect(describeBuild('1.10.2')).toBe('1.10.2');
  });
});

describe('readInstalledBuild', () => {
  it('reads the sha beside the package and the stamp from the manifest that names this build', () => {
    const t = makeInstall('1.10.2');
    expect(readInstalledBuild(t.layout, '1.10.2')).toBeNull(); // no .sha256
    addBuild(t.root, '1.10.2', '1.10.2', A, 1234);
    expect(readInstalledBuild(t.layout, '1.10.2')).toEqual({ version: '1.10.2', sha256: A, stamp: 1234 });
  });

  it('ignores a manifest of another build (the root copy of a newer rebuild) and says stamp unknown', () => {
    const t = makeInstall('1.10.2');
    addBuild(t.root, '1.10.2', '1.10.2', A);
    writeFileSync(
      join(t.root, 'manifest.json'),
      JSON.stringify({ version: '1.10.2', sha256: B, buildStamp: 99 }),
    );
    expect(readInstalledBuild(t.layout, '1.10.2')).toEqual({ version: '1.10.2', sha256: A, stamp: null });
  });

  it('takes the stamp from the installer copy in the root when the folder has none', () => {
    const root = mkdtempSync(join(tmpdir(), 'aom-build-'));
    const pkg = join(root, '1.10.2', 'aom-runner');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(root, '1.10.2', '.sha256'), A);
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({ version: '1.10.2', sha256: A, buildStamp: 77 }),
    );
    expect(readInstalledBuild(layoutFor(root, pkg), '1.10.2')).toEqual({
      version: '1.10.2',
      sha256: A,
      stamp: 77,
    });
  });
});

describe('manifest with a build stamp', () => {
  const base = {
    version: '1.10.2',
    file: 'aom-runner-1.10.2.tgz',
    sha256: A,
    minRunner: '1.10.0',
    floor: '1.10.0',
    allowDowngrade: false,
    nodeRuntime: {},
  };
  it('parses with and without the stamp, and rejects a bad one', () => {
    expect(RunnerReleaseManifestSchema.parse(base).buildStamp).toBeUndefined();
    expect(RunnerReleaseManifestSchema.parse({ ...base, buildStamp: 1700000000000 }).buildStamp).toBe(
      1700000000000,
    );
    expect(() => RunnerReleaseManifestSchema.parse({ ...base, buildStamp: -1 })).toThrow();
    expect(() => RunnerReleaseManifestSchema.parse({ ...base, buildStamp: 'now' })).toThrow();
  });

  it('is ignored by the shape a 1.10.2 runner parses with (the field is unknown there)', () => {
    const old = RunnerReleaseManifestSchema.omit({ buildStamp: true });
    const parsed = old.parse({ ...base, buildStamp: 1700000000000 });
    expect(parsed.version).toBe('1.10.2');
    expect('buildStamp' in parsed).toBe(false);
  });
});
