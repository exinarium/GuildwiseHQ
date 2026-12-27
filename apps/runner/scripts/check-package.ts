import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bundledPlaywrightProblem,
  compareTrees,
  lockfileRuntimeTree,
  packagedTree,
  specifierDrift,
} from '../src/signing/package-check.ts';

// check-package.ts <packageDir> <pnpm-lock.yaml>: run by scripts/package-runner.sh before the package is archived.
const [pkgDir, lockFile] = process.argv.slice(2);
if (!pkgDir || !lockFile) {
  console.error('usage: check-package.ts <packageDir> <pnpm-lock.yaml>');
  process.exit(2);
}

const problems: string[] = [];
let count = 0;
let playwright = '';
try {
  const lock = readFileSync(lockFile, 'utf8');
  const manifest = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
  );
  for (const d of specifierDrift(lock, 'apps/runner', manifest)) {
    problems.push(`package.json asks ${d.name} ${d.manifest}, pnpm-lock.yaml was written for ${d.lockfile}`);
  }
  const expected = lockfileRuntimeTree(lock);
  const found = packagedTree(pkgDir);
  problems.push(...found.problems, ...compareTrees(expected, found.packages));
  count = found.packages.size;
  try {
    playwright = JSON.parse(
      readFileSync(join(pkgDir, 'node_modules', 'playwright-core', 'package.json'), 'utf8'),
    ).version;
  } catch {
    problems.push('playwright-core is missing from the package');
  }
  if (playwright) {
    const p = bundledPlaywrightProblem(playwright);
    if (p) problems.push(p);
  }
} catch (err) {
  problems.push(err instanceof Error ? err.message : String(err));
}

if (problems.length > 0) {
  for (const p of problems) console.error(`package-runner: ${p}`);
  process.exit(1);
}
console.log(
  `package-runner: node_modules matches pnpm-lock.yaml (${count} packages); playwright-core ${playwright} has a verified Chromium for linux-x64, linux-arm64, darwin-x64, darwin-arm64`,
);
