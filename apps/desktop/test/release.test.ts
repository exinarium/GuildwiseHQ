import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DesktopReleaseManifestSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script without types
import { buildManifest, describeFile } from '../../../scripts/desktop-manifest.mjs';

const ROOT = resolve(import.meta.dirname, '../../..');

function dirWith(files: Array<[string, boolean]>): string {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-manifest-'));
  for (const [name, signed] of files) {
    writeFileSync(join(dir, name), `bytes of ${name}`);
    writeFileSync(join(dir, `${name}.meta.json`), JSON.stringify({ name, signed }));
  }
  return dir;
}

const ALL: Array<[string, boolean]> = [
  ['Guildwise-Setup-2.0.0-x64.exe', true],
  ['Guildwise-2.0.0-universal.dmg', true],
  ['Guildwise-2.0.0-universal-mac.zip', true],
  ['guildwise_2.0.0_amd64.deb', false],
  ['guildwise_2.0.0_arm64.deb', false],
  ['guildwise-2.0.0.x86_64.rpm', false],
  ['guildwise-2.0.0.aarch64.rpm', false],
];

describe('the release manifest script', () => {
  it('describes every package name of electron-builder.yml', () => {
    expect(describeFile('guildwise-2.0.0.aarch64.rpm')).toEqual({
      version: '2.0.0',
      os: 'linux',
      arch: 'arm64',
      kind: 'rpm',
      role: 'both',
    });
    expect(describeFile('Guildwise-2.0.0-test.1-universal-mac.zip')).toMatchObject({
      version: '2.0.0-test.1',
      kind: 'mac-zip',
      role: 'update',
    });
    expect(describeFile('notes.txt')).toBeNull();
  });

  it('writes a manifest the shared schema accepts, with sizes and checksums', () => {
    const m = buildManifest(dirWith(ALL), '2.0.0', { now: new Date('2026-12-17T00:00:00Z') });
    expect(DesktopReleaseManifestSchema.parse(m).files).toHaveLength(7);
    const deb = m.files.find((f: { name: string }) => f.name === 'guildwise_2.0.0_amd64.deb');
    expect(deb).toMatchObject({
      os: 'linux',
      arch: 'x64',
      kind: 'deb',
      size: 'bytes of guildwise_2.0.0_amd64.deb'.length,
      signed: false,
    });
  });

  it('refuses unsigned Windows or macOS files for a release, and allows them for a test build', () => {
    const files: Array<[string, boolean]> = ALL.map(([n]) => [n.replace('2.0.0', '2.0.0'), false]);
    const dir = dirWith(files);
    expect(() => buildManifest(dir, '2.0.0', { requireSigned: true })).toThrow(/unsigned: Guildwise/);
    expect(buildManifest(dir, '2.0.0', { requireSigned: false }).files).toHaveLength(7);
  });

  it('refuses a file of another version', () => {
    expect(() => buildManifest(dirWith([['guildwise_1.9.0_amd64.deb', false]]), '2.0.0')).toThrow(
      /expected 2.0.0/,
    );
  });
});

describe('no signing secret in the repository', () => {
  it('has no certificate, key or password file tracked, and the builder config names none', () => {
    const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n');
    const secrets = tracked.filter(
      (f) => /\.(p12|pfx|p8|minisign)$/i.test(f) || /(^|\/)AuthKey_.*\.p8$/.test(f),
    );
    expect(secrets).toEqual([]);
    const yml = readFileSync(join(ROOT, 'apps/desktop/electron-builder.yml'), 'utf8');
    expect(yml).not.toMatch(/password|cscLink|cscKeyPassword|certificateFile/i);
    const gitignore = readFileSync(join(ROOT, '.gitignore'), 'utf8');
    for (const p of ['*.p12', '*.pfx', '*.p8']) expect(gitignore).toContain(p);
  });
});
