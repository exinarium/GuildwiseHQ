#!/usr/bin/env node
// Writes the desktop app's release manifest (unsigned) and SHA256SUMS for the files in a directory.
//
//   node scripts/desktop-manifest.mjs <dir> <version> [--require-signed=true|false]
//
// Each package has a `<file>.meta.json` next to it ({"name", "signed"}) written by its build job. The kind, system and
// architecture follow from the file name (electron-builder.yml's artifactName patterns). With --require-signed=true (a
// release tag without a pre-release part) any unsigned Windows or macOS file fails the run. The owner signs the
// manifest afterwards with scripts/sign-desktop-release.sh.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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

export function buildManifest(dir, version, { requireSigned = false, now = new Date() } = {}) {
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
  const unsigned = files.filter((f) => f.os !== 'linux' && !f.signed);
  if (requireSigned && unsigned.length)
    throw new Error(
      `a release needs signed Windows and macOS files; unsigned: ${unsigned.map((f) => f.name).join(', ')}`,
    );
  return { product: 'guildwise-desktop', version, releasedAt: now.toISOString(), files };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [dir, version, ...rest] = process.argv.slice(2);
  if (!dir || !version) {
    console.error('usage: desktop-manifest.mjs <dir> <version> [--require-signed=true|false]');
    process.exit(2);
  }
  try {
    const m = buildManifest(dir, version, { requireSigned: rest.includes('--require-signed=true') });
    writeFileSync(join(dir, 'desktop-manifest.json'), `${JSON.stringify(m, null, 2)}\n`);
    writeFileSync(join(dir, 'SHA256SUMS'), m.files.map((f) => `${f.sha256}  ${f.name}\n`).join(''));
    console.log(`wrote desktop-manifest.json (${m.files.length} files) and SHA256SUMS for ${version}`);
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
}
