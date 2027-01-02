#!/usr/bin/env node
// Writes the desktop app's release manifest (unsigned) and SHA256SUMS for the files in a directory.
//
//   node scripts/desktop-manifest.mjs <dir> <version>
//
// Each package has a `<file>.meta.json` next to it ({"name", "signed"}) written by its build job. The kind, system and
// architecture follow from the file name (electron-builder.yml's artifactName patterns). The signing rule follows from
// the version (owner decision 2026-12-31): a final version (2.0.0) needs signed and notarized macOS files and fails the
// run naming every unsigned one; its Windows file may be unsigned (no publisher certificate yet). A pre-release
// (2.0.0-test.1) may ship any mix of signed and unsigned files. Next to the manifest and SHA256SUMS it writes
// release-title.txt and release-notes.md for the GitHub release. The owner signs the manifest afterwards with
// scripts/sign-desktop-release.sh.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PATTERNS = [
  [
    /^Guildwise-Setup-(.+)-(x64|arm64)\.exe$/,
    (m) => ({ os: 'windows', arch: m[2], kind: 'nsis', role: 'both' }),
  ],
  [
    /^Guildwise-(.+)-universal\.dmg$/,
    () => ({ os: 'macos', arch: 'universal', kind: 'dmg', role: 'download' }),
  ],
  [
    /^Guildwise-(.+)-universal-mac\.zip$/,
    () => ({ os: 'macos', arch: 'universal', kind: 'mac-zip', role: 'update' }),
  ],
  [
    /^guildwise_(.+)_(amd64|arm64)\.deb$/,
    (m) => ({ os: 'linux', arch: m[2] === 'amd64' ? 'x64' : 'arm64', kind: 'deb', role: 'both' }),
  ],
  [
    /^guildwise-(.+)\.(x86_64|aarch64)\.rpm$/,
    (m) => ({ os: 'linux', arch: m[2] === 'x86_64' ? 'x64' : 'arm64', kind: 'rpm', role: 'both' }),
  ],
];

export function describeFile(name) {
  for (const [re, f] of PATTERNS) {
    const m = re.exec(name);
    if (m) return { version: m[1], ...f(m) };
  }
  return null;
}

/** A version with a pre-release part (2.0.0-test.1) is a test build. */
export const isPreRelease = (version) => version.includes('-');

/** The files a release of this version may not ship: a final version needs signed (and notarized) macOS files. */
export function blockedUnsigned(files, version) {
  if (isPreRelease(version)) return [];
  return files.filter((f) => f.os === 'macos' && !f.signed);
}

/** The GitHub release title and notes for a manifest. */
export function releaseText(manifest) {
  const { version, files } = manifest;
  const pre = isPreRelease(version);
  const winUnsigned = files.filter((f) => f.os === 'windows' && !f.signed);
  const macUnsigned = files.filter((f) => f.os === 'macos' && !f.signed);
  const title = pre
    ? `Guildwise app ${version} (${winUnsigned.length || macUnsigned.length ? 'unsigned test build' : 'test build'})`
    : `Guildwise app ${version}`;
  const lines = [
    `Guildwise app ${version}${pre ? ', a test build' : ''}.`,
    '',
    'SHA256SUMS lists the SHA-256 checksum of every file. desktop-manifest.json lists the same files and is signed ' +
      'with the Guildwise release key (desktop-manifest.json.minisig); the app installs an update only through it.',
  ];
  for (const f of winUnsigned)
    lines.push(
      '',
      `Windows: ${f.name} is not signed by a publisher. When you open it, Windows warns about an unknown publisher: ` +
        'click More info, then Run anyway. Check the file first against SHA256SUMS. In PowerShell, in the folder of ' +
        `the file, (Get-FileHash .\\${f.name}).Hash -eq '${f.sha256}' must answer True.`,
    );
  if (files.some((f) => f.os === 'macos'))
    lines.push(
      '',
      macUnsigned.length
        ? 'macOS: this test build is not signed. To open it, open System Settings, Privacy & Security, and click ' +
            'Open Anyway. A signed and notarized app needs none of this.'
        : 'macOS: signed with the Guildwise Apple Developer ID and notarized by Apple.',
    );
  return { title, notes: `${lines.join('\n')}\n` };
}

export function buildManifest(dir, version, { now = new Date() } = {}) {
  const files = [];
  for (const meta of readdirSync(dir)
    .filter((n) => n.endsWith('.meta.json'))
    .sort()) {
    const { name, signed } = JSON.parse(readFileSync(join(dir, meta), 'utf8'));
    const d = describeFile(name);
    if (!d) throw new Error(`${name}: not a desktop package name`);
    if (d.version !== version) throw new Error(`${name}: version ${d.version}, expected ${version}`);
    const body = readFileSync(join(dir, name));
    const { version: _v, ...rest } = d;
    files.push({
      name,
      ...rest,
      size: statSync(join(dir, name)).size,
      sha256: createHash('sha256').update(body).digest('hex'),
      signed: signed === true,
    });
  }
  if (!files.length) throw new Error(`no packages in ${dir}`);
  const blocked = blockedUnsigned(files, version);
  if (blocked.length)
    throw new Error(
      `a final release needs signed and notarized macOS files; unsigned: ${blocked.map((f) => f.name).join(', ')}`,
    );
  return { product: 'guildwise-desktop', version, releasedAt: now.toISOString(), files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const [dir, version, ...rest] = args;
  if (!dir || !version || rest.length || args.some((a) => a.startsWith('--'))) {
    console.error('usage: desktop-manifest.mjs <dir> <version>');
    process.exit(2);
  }
  try {
    const m = buildManifest(dir, version);
    const { title, notes } = releaseText(m);
    writeFileSync(join(dir, 'desktop-manifest.json'), `${JSON.stringify(m, null, 2)}\n`);
    writeFileSync(join(dir, 'SHA256SUMS'), m.files.map((f) => `${f.sha256}  ${f.name}\n`).join(''));
    writeFileSync(join(dir, 'release-title.txt'), title);
    writeFileSync(join(dir, 'release-notes.md'), notes);
    console.log(
      `wrote desktop-manifest.json (${m.files.length} files), SHA256SUMS and the release text for ${version}`,
    );
    if (!isPreRelease(version) && m.files.some((f) => f.os === 'windows' && !f.signed))
      console.log('::notice::the Windows file is not signed by a publisher (allowed for a final version)');
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
}
