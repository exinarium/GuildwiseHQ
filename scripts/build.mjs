// The build command for a tester box (read-only node_modules). Start it with node, never through pnpm:
//   node scripts/build.mjs          lockfile check, build, then check every dist is current
//   node scripts/build.mjs --check  no build; prints the state per app, exit 0 when all are current
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildState, installedLockfile, runBuild, sourceKey } from './build-stamp.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

const lock = installedLockfile(root);
if (!lock.ok) {
  console.error(`E2E build: ${lock.line}`);
  process.exit(2);
}

const started = Date.now();
if (!checkOnly) {
  try {
    runBuild(root);
  } catch (error) {
    console.error(`E2E build: the build failed (exit ${error?.status ?? 'error'}, output above)`);
    process.exit(1);
  }
}

const source = sourceKey(root);
if (!source) {
  console.error('E2E build: cannot read the git state of the work copy, so freshness is unknown');
  process.exit(1);
}
const states = buildState(root, source.key);
for (const s of states) {
  if (checkOnly || s.state !== 'current')
    console.log(`${s.dir}/dist: ${s.state}${s.detail ? ` (${s.detail})` : ''}`);
}
if (states.some((s) => s.state !== 'current')) {
  process.exit(1);
}
if (!checkOnly) {
  console.log(
    `Built ${states.map((s) => s.dir).join(', ')} at ${source.commit.slice(0, 7)} in ${Math.round((Date.now() - started) / 1000)}s`,
  );
}
