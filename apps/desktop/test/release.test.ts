import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DesktopReleaseManifestSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script without types
import { buildManifest, describeFile } from '../../../scripts/desktop-manifest.mjs';
import { LINUX_INSTALL_SCRIPT, linuxPackageQuery } from '../src/core/update/apply.ts';

const ROOT = resolve(import.meta.dirname, '../../..');

/** A text file with LF line endings: a Windows checkout has CRLF line endings. */
const readText = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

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

describe('the Linux package name', () => {
  /** The lines of one top-level section of electron-builder.yml. */
  const section = (name: string): string[] => {
    const lines = readText(join(ROOT, 'apps/desktop/electron-builder.yml')).split('\n');
    const start = lines.indexOf(`${name}:`);
    if (start < 0) return [];
    const end = lines.findIndex((l, i) => i > start && /^\S/.test(l));
    return lines.slice(start + 1, end < 0 ? undefined : end);
  };

  it('is the name the updater queries and root checks, for both deb and rpm', () => {
    // fpm names an rpm after the product ('Guildwise') unless the rpm options name it
    for (const kind of ['deb', 'rpm'] as const) {
      expect(section(kind)).toContain('  packageName: guildwise');
      expect(linuxPackageQuery[kind].args.at(-1)).toBe('guildwise');
    }
    expect(LINUX_INSTALL_SCRIPT).toContain('= guildwise ]');
    // the linux: section has no packageName in electron-builder's schema
    expect(section('linux').some((l) => l.includes('packageName'))).toBe(false);
  });
  it('is checked on the built packages in CI', () => {
    const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain(`dpkg-deb -f "$f" Package`);
    expect(ci).toContain(`rpm -qp --qf '%{NAME}' "$f"`);
  });
});

describe('the desktop release workflow', () => {
  const wf = readText(join(ROOT, '.github/workflows/desktop-release.yml'));
  const lines = wf.split('\n');

  it('has no one-line run whose text YAML would read as a mapping', () => {
    // `run: a "x: y"` as a plain scalar is invalid YAML and GitHub rejects the whole workflow
    const bad = lines.filter((l) => {
      const m = /^\s*(?:- )?run: (.+)$/.exec(l);
      return m?.[1] && !/^[|>]/.test(m[1]) && /: |\s#/.test(m[1]);
    });
    expect(bad).toEqual([]);
  });
  it('never reads secrets in a step condition (GitHub does not allow it)', () => {
    expect(lines.filter((l) => /^\s*(?:- )?if:.*secrets\./.test(l))).toEqual([]);
  });
  it('fails a signed Windows build loudly when the Azure sign-in is not set up', () => {
    const guard = wf.slice(wf.indexOf('- name: Check the Azure sign-in for signing'));
    expect(guard).toMatch(/^- name: Check the Azure sign-in for signing\n\s+if: env\.SIGNED == 'true'/);
    for (const n of [
      'WIN_SIGNING_ACCOUNT',
      'WIN_CERT_PROFILE',
      'WIN_PUBLISHER_NAME',
      'AZURE_TENANT_ID',
      'AZURE_CLIENT_ID',
    ])
      expect(guard.slice(0, guard.indexOf('- name: Azure workload identity token'))).toContain(n);
    expect(guard).toContain('::error::No Azure sign-in for signing');
    // the guard runs before the signed package step
    expect(wf.indexOf('Check the Azure sign-in')).toBeLessThan(wf.indexOf('- name: Package (signed)\n'));
  });
});
