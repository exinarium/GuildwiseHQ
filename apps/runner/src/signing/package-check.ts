import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseYamlDocumentsLimited } from '@aom/shared';
import { PLAYWRIGHT_CHROMIUM } from '../toolchain/pins.ts';
import { chromiumBuildFor } from '../toolchain/playwright.ts';
import type { Platform } from '../toolchain/types.ts';

/**
 * Checks `scripts/package-runner.sh` runs on the runner package before it is archived: the packaged node_modules must be
 * exactly what pnpm-lock.yaml installs (name and version of every package, direct and indirect), and the bundled
 * playwright-core must have a verified Chromium on every supported system. Every failure here stops packaging.
 */

/** The systems the installer and the signed manifest support (the keys of scripts/node-runtime.json). */
export const RUNNER_PACKAGE_PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'] as const;

/** `version` is the plain version, without the peer suffix. */
export type PackageEntry = { name: string; version: string };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const entryKey = (e: PackageEntry): string => `${e.name}@${e.version}`;
const plainVersion = (v: string): string => v.split('(')[0] ?? v;

/** The lockfile has several YAML documents (the first holds the pnpm version itself): take the one with the importer. */
function lockDocument(lockText: string, importer: string): Obj {
  const doc = parseYamlDocumentsLimited(lockText, 20)
    .map(obj)
    .find((d) => obj(d.importers)[importer] !== undefined && d.snapshots !== undefined);
  if (!doc) throw new Error(`pnpm-lock.yaml has no importer "${importer}" with snapshots`);
  return doc;
}

/** A dependency value in a snapshot or importer: a version, or an alias `<real-name>@<version>`. */
function resolveDep(
  name: string,
  value: string,
  where: string,
): { name: string; key: string; entry: PackageEntry } {
  if (/^\d/.test(value))
    return { name, key: `${name}@${value}`, entry: { name, version: plainVersion(value) } };
  const alias = /^(@?[^@\s]+(?:\/[^@\s]+)?)@(\d.*)$/.exec(value);
  if (alias?.[1] && alias[2]) {
    return { name, key: value, entry: { name: alias[1], version: plainVersion(alias[2]) } };
  }
  throw new Error(
    `pnpm-lock.yaml: ${where} lists ${name} as "${value}", which this check does not understand`,
  );
}

/**
 * name@version of every package the lockfile installs for the production dependencies of `importer`, direct and indirect.
 * Workspace links (`link:...`) are followed into their importer; the workspace package itself is not listed (it is bundled
 * into dist/). Anything this parser does not understand is an error naming it: it never skips an entry.
 */
export function lockfileRuntimeTree(lockText: string, importer = 'apps/runner'): Map<string, PackageEntry> {
  const doc = lockDocument(lockText, importer);
  const importers = obj(doc.importers);
  const snapshots = obj(doc.snapshots);
  const out = new Map<string, PackageEntry>();
  const seenImporters = new Set<string>();
  const queue: { name: string; key: string }[] = [];
  const queued = new Set<string>();

  const addImporter = (path: string) => {
    if (seenImporters.has(path)) return;
    seenImporters.add(path);
    const imp = importers[path];
    if (!imp) throw new Error(`pnpm-lock.yaml has no importer "${path}"`);
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [name, raw] of Object.entries(obj(obj(imp)[field]))) {
        const version = str(obj(raw).version);
        if (version === null)
          throw new Error(`pnpm-lock.yaml: importer ${path} lists ${name} without a version`);
        if (version.startsWith('link:')) {
          addImporter(posix.normalize(posix.join(path, version.slice('link:'.length))));
          continue;
        }
        const r = resolveDep(name, version, `importer ${path}`);
        out.set(entryKey(r.entry), r.entry);
        if (!queued.has(r.key)) {
          queued.add(r.key);
          queue.push({ name: r.name, key: r.key });
        }
      }
    }
  };
  addImporter(importer);

  for (let i = 0; i < queue.length; i++) {
    const { key } = queue[i] as { name: string; key: string };
    const snap = snapshots[key];
    if (snap === undefined) throw new Error(`pnpm-lock.yaml has no snapshot for ${key}`);
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [name, raw] of Object.entries(obj(obj(snap)[field]))) {
        const value = str(raw);
        if (value === null) throw new Error(`pnpm-lock.yaml: ${key} lists ${name} without a version`);
        if (/^(link|file|git|https?):/.test(value)) {
          throw new Error(
            `pnpm-lock.yaml: ${key} depends on ${name} as "${value}", which this check does not support`,
          );
        }
        const r = resolveDep(name, value, key);
        out.set(entryKey(r.entry), r.entry);
        if (!queued.has(r.key)) {
          queued.add(r.key);
          queue.push({ name: r.name, key: r.key });
        }
      }
    }
  }
  return out;
}

/** Direct dependencies of `importer` whose package.json specifier differs from the lockfile's `specifier`. */
export function specifierDrift(
  lockText: string,
  importer: string,
  manifest: { dependencies?: Record<string, string> },
): { name: string; lockfile: string; manifest: string }[] {
  const imp = obj(obj(lockDocument(lockText, importer).importers)[importer]);
  const locked = obj(imp.dependencies);
  const drift: { name: string; lockfile: string; manifest: string }[] = [];
  for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
    const lockfile = str(obj(locked[name]).specifier);
    if (lockfile !== spec)
      drift.push({ name, lockfile: lockfile ?? '(not in the lockfile)', manifest: spec });
  }
  return drift;
}

/** name@version of every package under `<dir>/node_modules`, nested node_modules included (lstat, never follows links). */
export function packagedTree(dir: string): { packages: Map<string, PackageEntry>; problems: string[] } {
  const packages = new Map<string, PackageEntry>();
  const problems: string[] = [];
  const walk = (nm: string, prefix: string) => {
    let names: string[];
    try {
      names = readdirSync(nm);
    } catch {
      return;
    }
    for (const entry of names.sort()) {
      if (entry.startsWith('.')) continue;
      const path = join(nm, entry);
      if (entry.startsWith('@')) {
        if (lstatSync(path).isSymbolicLink()) {
          problems.push(`${prefix}${entry} is a symbolic link, not a package folder`);
          continue;
        }
        for (const inner of readdirSync(path).sort()) pkg(join(path, inner), `${entry}/${inner}`, prefix);
      } else pkg(path, entry, prefix);
    }
  };
  const pkg = (path: string, name: string, prefix: string) => {
    const shown = `${prefix}${name}`;
    if (lstatSync(path).isSymbolicLink()) {
      problems.push(`${shown} is a symbolic link, not a package folder`);
      return;
    }
    let meta: Obj;
    try {
      meta = obj(JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')));
    } catch {
      problems.push(`${shown} has no readable package.json`);
      return;
    }
    const foundName = str(meta.name);
    const version = str(meta.version);
    if (foundName !== name || version === null) {
      problems.push(
        `${shown} has a package.json that says ${foundName ?? '(no name)'}@${version ?? '(no version)'}`,
      );
      return;
    }
    const entry = { name, version };
    packages.set(entryKey(entry), entry);
    walk(join(path, 'node_modules'), `${shown} > `);
  };
  walk(join(dir, 'node_modules'), '');
  return { packages, problems };
}

/** Differences as plain lines. Empty: the two trees are identical. */
export function compareTrees(
  expected: Map<string, PackageEntry>,
  found: Map<string, PackageEntry>,
): string[] {
  const group = (m: Map<string, PackageEntry>) => {
    const g = new Map<string, Set<string>>();
    for (const e of m.values()) g.set(e.name, (g.get(e.name) ?? new Set()).add(e.version));
    return g;
  };
  const exp = group(expected);
  const got = group(found);
  const lines: string[] = [];
  for (const name of [...new Set([...exp.keys(), ...got.keys()])].sort()) {
    const want = [...(exp.get(name) ?? [])].sort();
    const have = [...(got.get(name) ?? [])].sort();
    if (want.join() === have.join()) continue;
    if (want.length === 0) lines.push(`${name}@${have.join(', ')} is in the package but not in the lockfile`);
    else if (have.length === 0)
      lines.push(`${name}@${want.join(', ')} is in the lockfile but missing from the package`);
    else lines.push(`${name}: the lockfile has ${want.join(', ')}, the package has ${have.join(', ')}`);
  }
  return lines;
}

const SYSTEM_NAMES: Record<string, string> = {
  'linux-x64': 'Linux x64',
  'linux-arm64': 'Linux arm64',
  'darwin-x64': 'macOS x64',
  'darwin-arm64': 'macOS arm64',
};

/** Every supported system must have a verified Chromium for this playwright-core version. null when it does. */
export function bundledPlaywrightProblem(
  version: string,
  platforms: readonly string[] = RUNNER_PACKAGE_PLATFORMS,
): string | null {
  const missing = platforms.filter((p) => {
    const cut = p.indexOf('-');
    return !chromiumBuildFor(version, p.slice(0, cut) as Platform, p.slice(cut + 1)).ok;
  });
  if (missing.length === 0) return null;
  const names = missing.map((p) => SYSTEM_NAMES[p] ?? p).join(', ');
  const known = Object.keys(PLAYWRIGHT_CHROMIUM.versions).join(', ');
  return `the bundled Playwright (playwright-core ${version}) has no verified Chromium checksum in apps/runner/src/toolchain/pins.ts for ${names}, so the PDF renderer could not be installed there. Pin playwright-core in apps/runner/package.json and pnpm-lock.yaml to a version the table knows (${known}), or add owner-approved checksums for this version.`;
}
