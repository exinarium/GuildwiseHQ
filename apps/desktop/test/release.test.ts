import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DesktopReleaseManifestSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script without types
import * as manifestScript from '../../../scripts/desktop-manifest.mjs';
import { LINUX_INSTALL_SCRIPT, linuxPackageQuery } from '../src/core/update/apply.ts';

const { blockedUnsigned, buildManifest, describeFile, isPreRelease, releaseText } = manifestScript;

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

  /** The package files of a version, with the Windows and macOS signing state chosen. */
  const filesOf = (version: string, win: boolean, mac: boolean): Array<[string, boolean]> =>
    ALL.map(([n, s]) => {
      const name = n.replace('2.0.0', version);
      if (name.endsWith('.exe')) return [name, win];
      if (name.includes('universal')) return [name, mac];
      return [name, s];
    });

  type Manifest = { files: Array<{ name: string; os: string; signed: boolean }> };

  describe.each([
    ['2.0.0', false],
    ['2.0.0-test.1', true],
  ])('version %s', (version, pre) => {
    it.each([
      [true, true],
      [false, true],
      [true, false],
      [false, false],
    ])('Windows signed %s, macOS signed %s', (win, mac) => {
      const dir = dirWith(filesOf(version, win, mac));
      if (!pre && !mac) {
        // a final release never ships an unsigned macOS file, whatever the Windows state; the error names the files
        expect(() => buildManifest(dir, version)).toThrow(
          `unsigned: Guildwise-${version}-universal-mac.zip, Guildwise-${version}-universal.dmg`,
        );
        return;
      }
      const m: Manifest = buildManifest(dir, version);
      expect(m.files).toHaveLength(7);
      for (const f of m.files)
        expect(f.signed).toBe(f.os === 'windows' ? win : f.os === 'macos' ? mac : false);
    });
  });

  it('no longer takes the old --require-signed option', () => {
    // a final version with unsigned Windows and signed macOS passes even when an old caller asks for signed files
    const m: Manifest = buildManifest(dirWith(filesOf('2.0.0', false, true)), '2.0.0', {
      requireSigned: true,
    });
    expect(m.files.find((f) => f.os === 'windows')?.signed).toBe(false);
  });

  it('refuses a file of another version', () => {
    expect(() => buildManifest(dirWith([['guildwise_1.9.0_amd64.deb', false]]), '2.0.0')).toThrow(
      /expected 2.0.0/,
    );
  });

  it('tells a pre-release from a final version', () => {
    expect(isPreRelease('2.0.0')).toBe(false);
    expect(isPreRelease('2.0.0-test.1')).toBe(true);
    const files = [
      { name: 'a.exe', os: 'windows', signed: false },
      { name: 'b.dmg', os: 'macos', signed: false },
      { name: 'c.deb', os: 'linux', signed: false },
    ];
    expect(blockedUnsigned(files, '2.0.0').map((f: { name: string }) => f.name)).toEqual(['b.dmg']);
    expect(blockedUnsigned(files, '2.0.0-test.1')).toEqual([]);
  });
});

describe('the release title and notes', () => {
  const text = (version: string, win: boolean, mac: boolean): { title: string; notes: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-text-'));
    for (const [n, s] of ALL) {
      const name = n.replace('2.0.0', version);
      const signed = name.endsWith('.exe') ? win : name.includes('universal') ? mac : s;
      writeFileSync(join(dir, name), `bytes of ${name}`);
      writeFileSync(join(dir, `${name}.meta.json`), JSON.stringify({ name, signed }));
    }
    return releaseText(buildManifest(dir, version));
  };

  it('says unsigned test build only for a pre-release', () => {
    expect(text('2.0.0-test.1', false, false).title).toBe('Guildwise app 2.0.0-test.1 (unsigned test build)');
    expect(text('2.0.0-test.1', false, true).title).toContain('unsigned test build');
    expect(text('2.0.0-test.1', true, false).title).toContain('unsigned test build');
    expect(text('2.0.0-test.1', true, true).title).toBe('Guildwise app 2.0.0-test.1 (test build)');
    expect(text('2.0.0', false, true).title).toBe('Guildwise app 2.0.0');
    expect(text('2.0.0', true, true).title).toBe('Guildwise app 2.0.0');
  });

  it('says an unsigned Windows file is not signed by a publisher and can be checked with SHA256SUMS', () => {
    const { notes } = text('2.0.0', false, true);
    expect(notes).toContain('Guildwise-Setup-2.0.0-x64.exe is not signed by a publisher');
    expect(notes).toContain('SHA256SUMS');
    expect(notes).toContain('More info, then Run anyway');
    expect(notes).toMatch(/\(Get-FileHash \.\\Guildwise-Setup-2\.0\.0-x64\.exe\)\.Hash -eq '[0-9a-f]{64}'/);
    expect(notes).toContain('notarized by Apple');
    const signed = text('2.0.0', true, true).notes;
    expect(signed).not.toContain('not signed by a publisher');
    expect(signed).not.toContain('Run anyway');
  });

  it('tells how to open an unsigned Mac test build without the old right-click advice', () => {
    const { notes } = text('2.0.0-test.1', true, false);
    expect(notes).toContain('System Settings, Privacy & Security, and click Open Anyway');
    expect(notes).not.toMatch(/right[- ]click|control[- ]click/i);
  });

  it('never advises switching off a protection', () => {
    for (const v of ['2.0.0', '2.0.0-test.1'])
      for (const [w, m] of [
        [false, false],
        [false, true],
        [true, false],
        [true, true],
      ] as const) {
        if (v === '2.0.0' && !m) continue;
        expect(text(v, w, m).notes).not.toMatch(
          /turn off|disable|switch off|SmartScreen|Defender|Gatekeeper/i,
        );
      }
  });
});

describe('the release manifest command', () => {
  const script = join(ROOT, 'scripts/desktop-manifest.mjs');
  const run = (args: string[]): { status: number; out: string } => {
    try {
      return { status: 0, out: execFileSync('node', [script, ...args], { encoding: 'utf8', stdio: 'pipe' }) };
    } catch (err) {
      const e = err as { status: number; stderr: string };
      return { status: e.status, out: e.stderr };
    }
  };
  const filesOf = (win: boolean, mac: boolean): Array<[string, boolean]> =>
    ALL.map(([n, s]) => [n, n.endsWith('.exe') ? win : n.includes('universal') ? mac : s]);

  it('writes the manifest, SHA256SUMS, release title and notes for a final version with unsigned Windows', () => {
    const dir = dirWith(filesOf(false, true));
    const r = run([dir, '2.0.0']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('::notice::the Windows file is not signed by a publisher');
    expect(readFileSync(join(dir, 'release-title.txt'), 'utf8')).toBe('Guildwise app 2.0.0');
    expect(readFileSync(join(dir, 'release-notes.md'), 'utf8')).toContain('not signed by a publisher');
    expect(readFileSync(join(dir, 'SHA256SUMS'), 'utf8')).toContain('  Guildwise-Setup-2.0.0-x64.exe\n');
    const m = JSON.parse(readFileSync(join(dir, 'desktop-manifest.json'), 'utf8'));
    expect(DesktopReleaseManifestSchema.parse(m).files).toHaveLength(7);
  });

  it('fails a final version with an unsigned macOS file, naming it', () => {
    const r = run([dirWith(filesOf(true, false)), '2.0.0']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('Guildwise-2.0.0-universal.dmg');
  });

  it('refuses the old --require-signed argument and any other option', () => {
    const dir = dirWith(filesOf(true, true));
    expect(run([dir, '2.0.0', '--require-signed=true']).status).toBe(2);
    expect(run([dir, '2.0.0', '--anything']).status).toBe(2);
    expect(run([dir]).status).toBe(2);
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
  it('lets the manifest script decide the signing rule and sets the release title and notes', () => {
    const step = wf.slice(wf.indexOf('- name: Write desktop-manifest.json and SHA256SUMS'));
    expect(wf).not.toContain('--require-signed');
    expect(step).toContain('node scripts/desktop-manifest.mjs out "$V"\n');
    expect(step).toContain('--title "$(cat out/release-title.txt)" --notes-file out/release-notes.md');
  });
  it('still signs Windows when the signing settings exist', () => {
    expect(wf).toContain('vars.WIN_SIGNING_ENDPOINT');
    expect(wf).toContain('- name: Package (signed)\n');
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
