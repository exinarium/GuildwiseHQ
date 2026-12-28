// Build stamp and freshness guard for the E2E harness.
//
// Each app that the harness starts from (server, web, runner) writes `dist/.build-stamp.json` at the end of its build.
// The stamp holds a source key: the top-level git tree ids at HEAD (without e2e/ and docs/) plus a hash of the
// uncommitted tracked diff outside them. The guard compares it with the work copy, so an old build is never tested.
// Plain Node ESM without dependencies, so it also runs in a box where pnpm cannot.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUILT_APPS = [
  {
    app: 'server',
    dir: 'apps/server',
    files: ['dist/main.mjs', 'dist/admin-create.mjs', 'dist/superadmin-create.mjs'],
  },
  { app: 'web', dir: 'apps/web', files: ['dist/index.html'] },
  { app: 'runner', dir: 'apps/runner', files: ['dist/aom-runner.mjs'] },
];
export const STAMP_FILE = 'dist/.build-stamp.json';
export const BUILD_COMMAND = 'node scripts/build.mjs';
const EXCLUDED = ['e2e', 'docs'];

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function git(root, args) {
  return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 1 << 30,
  });
}

/** { commit, key } of the work copy, or null when git is not available. */
export function sourceKey(root) {
  try {
    const commit = git(root, ['rev-parse', 'HEAD']).trim();
    const tree = git(root, ['ls-tree', 'HEAD'])
      .split('\n')
      .filter((line) => line && !EXCLUDED.includes(line.split('\t')[1]));
    const diff = git(root, [
      'diff',
      '--binary',
      '--ignore-submodules=all',
      'HEAD',
      '--',
      '.',
      ...EXCLUDED.map((name) => `:(exclude)${name}`),
    ]);
    return { commit, key: sha256(`${tree.join('\n')}\0${sha256(diff)}`) };
  } catch {
    return null;
  }
}

const readStamp = (root, dir) => {
  try {
    return JSON.parse(readFileSync(join(root, dir, STAMP_FILE), 'utf8'));
  } catch {
    return null;
  }
};

/** Installed dependencies against the lockfile, without pnpm. */
export function installedLockfile(root) {
  const installedPath = join(root, 'node_modules', '.pnpm', 'lock.yaml');
  const lockPath = join(root, 'pnpm-lock.yaml');
  if (!existsSync(installedPath)) {
    return {
      ok: false,
      line: 'dependencies are not installed (no node_modules/.pnpm/lock.yaml): an install is needed (pnpm install --frozen-lockfile; in a tester shift: aom devops install pnpm)',
    };
  }
  if (!existsSync(lockPath)) return { ok: true };
  const lock = readFileSync(lockPath, 'utf8').replace(/\r\n/g, '\n');
  const installed = readFileSync(installedPath, 'utf8').replace(/\r\n/g, '\n').trim();
  const documents = lock.split(/^---$/m);
  const last = documents[documents.length - 1].trim();
  if (installed === last || installed === lock.trim()) return { ok: true };
  return {
    ok: false,
    line: 'pnpm-lock.yaml differs from what is installed in node_modules (node_modules/.pnpm/lock.yaml): an install is needed (pnpm install --frozen-lockfile; in a tester shift: aom devops install pnpm)',
  };
}

/** Per app: 'current' | 'missing' | 'stale'. */
export function buildState(root, key) {
  return BUILT_APPS.map((a) => {
    const missing = a.files.filter((f) => !existsSync(join(root, a.dir, f)));
    if (missing.length > 0) {
      return { app: a.app, dir: a.dir, state: 'missing', detail: `no ${missing[0]}` };
    }
    const stamp = readStamp(root, a.dir);
    if (!stamp) return { app: a.app, dir: a.dir, state: 'missing', detail: `no ${STAMP_FILE}` };
    if (stamp.key !== key) {
      return {
        app: a.app,
        dir: a.dir,
        state: 'stale',
        detail: `built from ${String(stamp.commit).slice(0, 7)}, other sources`,
      };
    }
    return { app: a.app, dir: a.dir, state: 'current' };
  });
}

/** Runs the build the box can run: pnpm with its own pre-run check off for this one command. */
export function runBuild(root) {
  execFileSync('pnpm', ['--config.verify-deps-before-run=false', '-r', '--if-present', 'build'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, pnpm_config_verify_deps_before_run: 'false' },
  });
}

const notCurrent = (states) => states.filter((s) => s.state !== 'current');
const describe = (s) => `${s.dir}/dist is ${s.state} (${s.detail})`;
const stopLine = (reason) => `E2E build: ${reason}: run: ${BUILD_COMMAND}`;

/**
 * The E2E guard. Returns { state: 'current' }, { state: 'built', apps, ms } or { state: 'stop', line } (one line).
 * Never throws. opts.build replaces the build function; opts.build === false never builds.
 */
export function ensureFreshBuild(root, opts = {}) {
  try {
    const lock = installedLockfile(root);
    if (!lock.ok) return { state: 'stop', line: `E2E build: ${lock.line}` };
    const source = sourceKey(root);
    if (!source)
      return {
        state: 'stop',
        line: stopLine('cannot read the git state of the work copy, so freshness is unknown'),
      };
    const before = notCurrent(buildState(root, source.key));
    if (before.length === 0) return { state: 'current' };
    if (opts.build === false) return { state: 'stop', line: stopLine(describe(before[0])) };
    const started = Date.now();
    try {
      (opts.build ?? runBuild)(root);
    } catch (error) {
      const code = error && typeof error === 'object' && 'status' in error ? error.status : 'error';
      return {
        state: 'stop',
        line: `E2E build: the build failed (exit ${code}, output above): run: ${BUILD_COMMAND}, or ask DevOps to run it outside the sandbox`,
      };
    }
    const after = notCurrent(buildState(root, sourceKey(root)?.key ?? ''));
    if (after.length > 0) return { state: 'stop', line: stopLine(describe(after[0])) };
    return { state: 'built', apps: before.map((s) => s.dir), ms: Date.now() - started };
  } catch (error) {
    return {
      state: 'stop',
      line: stopLine(`the freshness check failed (${String(error?.message ?? error).split('\n')[0]})`),
    };
  }
}

/** CLI: run from an app folder at the end of its build; writes ./dist/.build-stamp.json. Never fails a build. */
export function writeStamp(appDir, root) {
  const source = sourceKey(root);
  if (!source) return false;
  const file = join(appDir, STAMP_FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ v: 1, commit: source.commit, key: source.key })}\n`);
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    writeStamp(process.cwd(), root);
  } catch {
    // a stamp is never worth failing a build
  }
  process.exit(0);
}
