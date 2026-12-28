import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bundledPlaywrightProblem,
  compareTrees,
  lockfileRuntimeTree,
  packagedTree,
  RUNNER_PACKAGE_PLATFORMS,
  specifierDrift,
} from '../src/signing/package-check.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterAll(cleanupTmp);

const repo = (p: string) => join(import.meta.dirname, '..', '..', '..', p);
const read = (p: string) => readFileSync(repo(p), 'utf8');

const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}

---
lockfileVersion: '9.0'

importers:

  apps/runner:
    dependencies:
      '@aom/shared':
        specifier: workspace:*
        version: link:../../packages/shared
      a:
        specifier: ^1.0.0
        version: 1.0.0
      peery:
        specifier: 2.0.0
        version: 2.0.0(a@1.0.0)
    devDependencies:
      dev-only:
        specifier: ^1.0.0
        version: 1.0.0

  packages/shared:
    dependencies:
      c:
        specifier: ^3.0.0
        version: 3.0.0

packages:

  a@1.0.0: {}

snapshots:

  a@1.0.0:
    dependencies:
      b: 1.5.0
      '@s/d': 4.0.0

  b@1.5.0: {}

  '@s/d@4.0.0': {}

  c@3.0.0: {}

  peery@2.0.0(a@1.0.0): {}

  dev-only@1.0.0: {}
`;

const MATCHING = { a: '1.0.0', b: '1.5.0', '@s/d': '4.0.0', c: '3.0.0', peery: '2.0.0' };

function writeTree(versions: Record<string, string>): string {
  const dir = tmp();
  for (const [name, version] of Object.entries(versions)) {
    const p = join(dir, 'node_modules', name);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, 'package.json'), JSON.stringify({ name, version }));
  }
  return dir;
}

const compare = (dir: string) => {
  const found = packagedTree(dir);
  return [...found.problems, ...compareTrees(lockfileRuntimeTree(LOCK), found.packages)];
};

describe('lockfile fidelity', () => {
  it('lists direct, indirect, peer-suffixed and linked-workspace dependencies, not @aom/shared or dev dependencies', () => {
    const names = [...lockfileRuntimeTree(LOCK).keys()].sort();
    expect(names).toEqual(['@s/d@4.0.0', 'a@1.0.0', 'b@1.5.0', 'c@3.0.0', 'peery@2.0.0']);
  });

  it('passes on a tree that matches the lockfile', () => {
    expect(compare(writeTree(MATCHING))).toEqual([]);
  });

  it('fails when a direct dependency has another version, naming both', () => {
    expect(compare(writeTree({ ...MATCHING, a: '1.1.0' }))).toEqual([
      'a: the lockfile has 1.0.0, the package has 1.1.0',
    ]);
  });

  it('fails when an indirect dependency has another version, naming both', () => {
    expect(compare(writeTree({ ...MATCHING, b: '1.6.2' }))).toEqual([
      'b: the lockfile has 1.5.0, the package has 1.6.2',
    ]);
  });

  it('fails for an extra and for a missing package', () => {
    const { c: _c, ...withoutC } = MATCHING;
    expect(compare(writeTree({ ...withoutC, extra: '0.1.0' }))).toEqual([
      'c@3.0.0 is in the lockfile but missing from the package',
      'extra@0.1.0 is in the package but not in the lockfile',
    ]);
  });

  it('accepts a version installed twice when both are in the lockfile, and sees nested packages', () => {
    const dir = writeTree(MATCHING);
    const nested = join(dir, 'node_modules', 'a', 'node_modules', 'b');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'package.json'), JSON.stringify({ name: 'b', version: '9.9.9' }));
    expect(compare(dir)).toEqual(['b: the lockfile has 1.5.0, the package has 1.5.0, 9.9.9']);
  });

  it('fails for a symbolic link and for a folder whose package.json names another package', () => {
    const dir = writeTree(MATCHING);
    symlinkSync(join(dir, 'node_modules', 'a'), join(dir, 'node_modules', 'linked'));
    const wrong = join(dir, 'node_modules', 'wrong');
    mkdirSync(wrong, { recursive: true });
    writeFileSync(join(wrong, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
    const { problems } = packagedTree(dir);
    expect(problems.join('\n')).toContain('linked is a symbolic link');
    expect(problems.join('\n')).toContain('wrong has a package.json that says other@1.0.0');
  });

  it('ignores .bin', () => {
    const dir = writeTree(MATCHING);
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
    expect(compare(dir)).toEqual([]);
  });

  it('reads an aliased dependency under its real name', () => {
    const lock = LOCK.replace('      b: 1.5.0', '      b: real-b@1.5.0').replace(
      '  b@1.5.0: {}',
      '  real-b@1.5.0: {}',
    );
    expect([...lockfileRuntimeTree(lock).keys()]).toContain('real-b@1.5.0');
  });

  it('fails closed on an entry it does not understand or a missing snapshot', () => {
    expect(() => lockfileRuntimeTree(LOCK.replace('      b: 1.5.0', '      b: file:../b'))).toThrow(
      /b as "file:\.\.\/b"/,
    );
    expect(() => lockfileRuntimeTree(LOCK.replace('  c@3.0.0: {}\n', ''))).toThrow(
      /no snapshot for c@3\.0\.0/,
    );
  });
});

describe('specifierDrift', () => {
  it('names the package and both specifiers', () => {
    expect(specifierDrift(LOCK, 'apps/runner', { dependencies: { a: '^2.0.0' } })).toEqual([
      { name: 'a', lockfile: '^1.0.0', manifest: '^2.0.0' },
    ]);
  });
  it('is empty when the specifiers are equal', () => {
    expect(specifierDrift(LOCK, 'apps/runner', { dependencies: { a: '^1.0.0', peery: '2.0.0' } })).toEqual(
      [],
    );
  });
});

describe('the repository', () => {
  const runnerPkg = JSON.parse(read('apps/runner/package.json')) as { dependencies: Record<string, string> };

  it('the lockfile tree has playwright-core 1.65.0 and no @aom package', () => {
    const tree = lockfileRuntimeTree(read('pnpm-lock.yaml'));
    expect(tree.has('playwright-core@1.65.0')).toBe(true);
    expect([...tree.values()].filter((e) => e.name.startsWith('@aom/'))).toEqual([]);
  });

  it('package.json pins playwright-core exactly, to the lockfile version and specifier', () => {
    const spec = runnerPkg.dependencies['playwright-core'];
    expect(spec).toMatch(/^\d+\.\d+\.\d+$/);
    expect(specifierDrift(read('pnpm-lock.yaml'), 'apps/runner', runnerPkg)).toEqual([]);
    expect(lockfileRuntimeTree(read('pnpm-lock.yaml')).has(`playwright-core@${spec}`)).toBe(true);
  });

  it('the supported systems are the ones in scripts/node-runtime.json', () => {
    expect([...RUNNER_PACKAGE_PLATFORMS].sort()).toEqual(
      Object.keys(JSON.parse(read('scripts/node-runtime.json'))).sort(),
    );
  });
});

describe('bundled Playwright guard', () => {
  it('passes for a version the table knows', () => {
    expect(bundledPlaywrightProblem('1.65.0')).toBeNull();
  });

  it('fails for an unknown version, naming it and every system', () => {
    const msg = bundledPlaywrightProblem('1.66.1') ?? '';
    for (const part of ['1.66.1', 'Linux x64', 'Linux arm64', 'macOS x64', 'macOS arm64', 'pins.ts']) {
      expect(msg).toContain(part);
    }
  });

  it('fails for a system the table has no file for', () => {
    expect(bundledPlaywrightProblem('1.65.0', ['linux-x64', 'win32-x64'])).toMatch(/for win32-x64,/);
  });
});

describe('scripts/package-runner.sh', () => {
  const text = read('scripts/package-runner.sh');
  it('installs from the lockfile, checks the tree before archiving, and never runs npm install', () => {
    for (const part of [
      'install --frozen-lockfile --lockfile-only',
      'deploy --prod --frozen-lockfile',
      '--node-linker hoisted',
      'scripts/check-package.ts',
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toMatch(/(^|[^p])npm install/m);
    expect(text.indexOf('scripts/check-package.ts')).toBeLessThan(text.indexOf('tar -C "$STAGE"'));
    expect(text).not.toContain('--trust-lockfile');
  });
});
