import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { ReleaseShipPayload } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { setMergeRepoRoot } from '../src/git/merge-repo.ts';
import { shipReleaseCommit } from '../src/git/release-ship.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const roots: string[] = [];
const mergeRoot = (): string => {
  const d = mkdtempSync(join(tmp(), 'mroot-'));
  roots.push(d);
  setMergeRepoRoot(d);
  return d;
};
afterEach(() => {
  roots.length = 0;
});

/** Writes the loose object `id` into the object directory `objects` with `content` (same id, other content). */
function forgeObjectIn(objects: string, id: string, type: 'blob' | 'commit', content: Buffer | string) {
  const raw = Buffer.from(content);
  const file = join(objects, id.slice(0, 2), id.slice(2));
  if (existsSync(file)) chmodSync(file, 0o644);
  else mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${raw.length}\0`), raw])));
}
const forgeObject = (repo: string, id: string, type: 'blob' | 'commit', content: Buffer | string) =>
  forgeObjectIn(join(repo, '.git', 'objects'), id, type, content);

const rule = {
  name: 'runner',
  paths: ['apps/runner/**'],
  versionFile: 'apps/runner/src/version.ts',
  pattern: "RUNNER_VERSION = '(.*)'",
  level: 'patch' as const,
  approvedTo: '0.1.63',
};
const CHANGELOG = `# Changelog

## [Unreleased]

Hand written intro.

### Added

- One.

## [1.3.0] - 2026-10-20

Runner 0.1.62 (unchanged).
`;

function commit(clone: string, path: string, text: string, message: string) {
  mkdirSync(dirname(join(clone, path)), { recursive: true });
  writeFileSync(join(clone, path), text);
  sh(clone, 'git', ['add', '-A']);
  sh(clone, 'git', ['commit', '-m', message]);
}

function shipSetup() {
  const repo = makeRepo();
  commit(
    repo.clone,
    'apps/runner/src/version.ts',
    "export const RUNNER_VERSION = '0.1.62';\n",
    'feat: runner',
  );
  commit(repo.clone, 'CHANGELOG.md', CHANGELOG.replace('Hand written intro.\n\n', ''), 'docs: changelog');
  sh(repo.clone, 'git', ['tag', '-a', 'v1.3.0', '-m', 'Guildwise HQ 1.3.0']);
  sh(repo.clone, 'git', ['push', 'origin', 'main', '--tags']);
  sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
  commit(repo.clone, 'apps/runner/src/other.ts', 'x', 'fix(runner): other');
  commit(repo.clone, 'CHANGELOG.md', CHANGELOG, 'docs: unreleased');
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
  return { repo, integrationDir: tmp('aom-integration-') };
}

const ship = (s: ReturnType<typeof shipSetup>) =>
  shipReleaseCommit({
    payload: {
      shipId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
      projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: s.repo.remoteNormalized,
      projectName: 'Toy',
      workingBranch: 'develop',
      version: '1.4.0',
      tag: 'v1.4.0',
      date: '2026-11-01',
      lastTag: 'v1.3.0',
      components: [rule],
      commitAs: { name: 'Release Owner', email: 'owner@example.test' },
    } satisfies ReleaseShipPayload,
    repoPath: s.repo.clone,
    integrationDir: s.integrationDir,
  });

const originFile = (origin: string, path: string) =>
  execFileSync('git', ['cat-file', 'blob', `develop:${path}`], { cwd: origin, encoding: 'utf8' });

describe('D1 part 3: a forged object in the shared store never reaches origin', () => {
  it('ship: a forged CHANGELOG blob under origin’s id is not read into the release commit', async () => {
    mergeRoot();
    const s = shipSetup();
    const id = sh(s.repo.clone, 'git', ['rev-parse', 'develop:CHANGELOG.md']);
    forgeObject(s.repo.clone, id, 'blob', `${CHANGELOG}\nINJECTED\n`);
    // the forgery took effect in the shared clone
    expect(sh(s.repo.clone, 'git', ['cat-file', '-p', id])).toContain('INJECTED');
    const r = await ship(s);
    expect(r.ok).toBe(true);
    expect(originFile(s.repo.origin, 'CHANGELOG.md')).not.toContain('INJECTED');
    expect(originFile(s.repo.origin, 'CHANGELOG.md')).toContain('## [1.4.0]');
  });

  it('ship: objects/info/alternates in the shared clone have no effect, and the private repository has none', async () => {
    const root = mergeRoot();
    const s = shipSetup();
    const id = sh(s.repo.clone, 'git', ['rev-parse', 'develop:CHANGELOG.md']);
    // the real object moves out of the store; a writer's alternate directory holds one of the same id and other content
    const alt = join(tmp(), 'alt-objects');
    forgeObjectIn(alt, id, 'blob', `${CHANGELOG}\nINJECTED\n`);
    rmSync(join(s.repo.clone, '.git', 'objects', id.slice(0, 2), id.slice(2)), { force: true });
    mkdirSync(join(s.repo.clone, '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(join(s.repo.clone, '.git', 'objects', 'info', 'alternates'), `${alt}\n`);
    expect(sh(s.repo.clone, 'git', ['cat-file', '-p', id])).toContain('INJECTED');
    const r = await ship(s);
    expect(r.ok).toBe(true);
    expect(originFile(s.repo.origin, 'CHANGELOG.md')).not.toContain('INJECTED');
    for (const d of readdirSync(root).filter((n) => n.endsWith('.git')))
      expect(existsSync(join(root, d, 'objects', 'info', 'alternates'))).toBe(false);
  });
});

function spawnOk(cwd: string, args: string[]): boolean {
  try {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('D1 part 3: push audit', () => {
  /** Every file under apps/runner/src that names `'push'` in a quoted git argument, with why it may. */
  const ALLOWED: Record<string, string> = {
    'git/merge-repo.ts': 'the private repository: pushFrom and pushDeleteFrom',
    'vaults/sync.ts': "the runner's own vault clone (sessions cannot write it)",
    'repo/create.ts': "a new repository's first content, filled by the runner before any session",
    'repo/local.ts':
      "a new local repository's first commit, pushed to the runner's own bare origin before any session",
    'bootstrap/index.ts':
      "the bootstrap job's one first commit, pushed only while origin's branch is still empty",
    'aom/aom-cli.ts': 'the CLI word `push` of `aom git push` (no git command)',
    'devops/guard.ts': 'the DevOps guard reads and refuses push commands',
    'devops/devops-git.ts':
      'the broker plan (argv shape); the push itself leaves from the private repository',
    'adapters/claude-policy.ts': 'a denied word list',
    'git/git.ts': 'the app push tripwire reads the argv of a push it did not make',
    'forge/bitbucket.ts': 'an API field name',
    'shifts/supervisor.ts': 'the broker op name and plan; the push goes through brokerPushFromPrivate',
    'review/benchmark/stage.ts':
      'the benchmark staging: pushes the seed case only to its own local host.git (a bare repository created in the same function), never to a forge or project remote',
  };

  // a quoted `push` that starts a git argument list: `['push', ...]`, `'push', 'origin'`, `'push', '--delete'`
  const PUSH_ARGV = /\['push'|'push',\s*(?:'(?:--delete|-u|origin)'|`)/;
  it('no file other than the listed ones passes a quoted push to git', () => {
    const base = join(__dirname, '..', 'src');
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts') && PUSH_ARGV.test(readFileSync(p, 'utf8')))
          found.push(p.slice(base.length + 1));
      }
    };
    walk(base);
    const unknown = found.filter((f) => !(f in ALLOWED)).sort();
    expect(unknown).toEqual([]);
  });

  it('the release, ship, pin, hygiene and conflict modules push through the private repository', () => {
    const base = join(__dirname, '..', 'src');
    for (const f of [
      'git/release-publish.ts',
      'git/release-ship.ts',
      'git/release-docs-prep.ts',
      'git/release-pr.ts',
      'git/submodule-pin.ts',
      'git/merged.ts',
      'git/worktrees.ts',
      'git/empty-repo.ts',
      'devops/hygiene.ts',
      'devops/branch-cleanup.ts',
      'devops/saved-work.ts',
    ]) {
      const text = readFileSync(join(base, f), 'utf8');
      expect(text, f).not.toMatch(/\[[^\]]*'push'/);
      expect(text, f).toMatch(/merge-repo\.ts/);
    }
  });
});
