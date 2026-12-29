import { chmodSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { type GrantContext, grantPrecheck } from '../src/box/folder-check.ts';
import {
  configureDevopsWritten,
  GRANT_RECORD_FILE,
  grantFolders,
  inGrantFolder,
  recordGrantFolder,
} from '../src/box/grant-record.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { hygieneRepo } from '../src/devops/hygiene.ts';
import { git } from '../src/git/git.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerPaths } from '../src/paths.ts';
import { RepoCloner } from '../src/repo/clone.ts';
import { ShiftSupervisor } from '../src/shifts/supervisor.ts';
import { realExecutor } from '../src/toolchain/exec.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh, tmp, waitUntil } from './helpers.ts';

/**
 * card 22, review 22-3: a folder opened for writing in a DevOps outer box can hold a clone whose `.git/config`, hooks or
 * `.gitattributes` the box wrote. The runner records every such folder and never registers or runs git in a clone
 * inside one (repository scan, `aom git --repo`).
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

describe('the record of DevOps write grant folders', () => {
  it('records by real path, once, mode 600; inGrantFolder matches the folder and below it only', () => {
    const root = tmp('aom-gr-');
    const base = realpathSync(tmp('aom-gr-f-'));
    const g = join(base, 'guildwise-cloud');
    mkdirSync(g);
    symlinkSync(g, join(base, 'link'));
    expect(grantFolders(root)).toEqual([]);
    recordGrantFolder(root, join(base, 'link'));
    recordGrantFolder(root, g);
    expect(grantFolders(root)).toEqual([g]);
    expect(statSync(join(root, GRANT_RECORD_FILE)).mode & 0o777).toBe(0o600);
    expect(inGrantFolder(g, grantFolders(root))).toBe(g);
    expect(inGrantFolder(join(g, 'sub'), grantFolders(root))).toBe(g);
    expect(inGrantFolder(join(base, 'link', 'x'), grantFolders(root))).toBe(g);
    expect(inGrantFolder(`${g}-other`, grantFolders(root))).toBeNull();
    expect(inGrantFolder(base, grantFolders(root))).toBeNull();
  });

  it('the outer box records each folder it opens for writing before the box starts', () => {
    const home = realpathSync(tmp('aom-gr-h-'));
    chmodSync(home, 0o755);
    const work = join(home, 'work');
    mkdirSync(work, { mode: 0o755 });
    chmodSync(work, 0o755);
    const dataRoot = join(home, '.aom-runner');
    mkdirSync(dataRoot, { recursive: true });
    const adapter = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({ bin: 'no-such-claude' }),
      runnerPaths(dataRoot),
    );
    const ctx: GrantContext = {
      roots: [work],
      nl: {
        home,
        policyRoot: join(home, '.config', 'aom-runner'),
        worktrees: join(dataRoot, 'worktrees'),
        runnerRoot: dataRoot,
      },
      avoid: [],
    };
    const folder = join(work, 'guildwise-cloud');
    const out = (
      adapter as unknown as {
        openGrants(
          i: unknown,
          c: unknown,
          x: GrantContext,
          a: string[],
        ): { always: Array<{ real: string; close(): void }> };
      }
    ).openGrants({ cwd: home }, undefined, ctx, [folder]);
    expect(out.always.map((f) => f.real)).toEqual([folder]);
    for (const f of out.always) f.close();
    expect(grantFolders(dataRoot)).toEqual([folder]);
  });
});

describe('the runner never uses a clone inside a recorded grant folder', () => {
  it('the repository scan leaves it out (repos.report), and keeps the others', async () => {
    const repo = makeRepo();
    const other = join(repo.scanRoot, 'other');
    sh(repo.scanRoot, 'git', ['clone', '-q', repo.origin, other]);
    const dataDir = tmp('aom-data-');
    // a DevOps box was given `<scanRoot>/toy` for writing (the per-repo clone grant) and cloned into it
    recordGrantFolder(dataDir, repo.clone);
    h = await startHarness({}, { dataDir }, repo);
    await waitUntil(() => h!.server.of('hello').length > 0 || h!.server.of('repos.report').length > 0);
    const reported = [
      ...h.server
        .of('hello')
        .flatMap((m) => (m as unknown as { repos?: Array<{ localPath: string }> }).repos ?? []),
      ...h.server.of('repos.report').flatMap((m) => m.repos),
    ].map((r) => r.localPath);
    expect(reported.some((p) => realpathSync(p) === realpathSync(other))).toBe(true);
    expect(reported.some((p) => realpathSync(p) === realpathSync(repo.clone))).toBe(false);
  });

  it('`aom git fetch --repo` refuses such a clone', async () => {
    const repo = makeRepo();
    const root = tmp('aom-gr-sup-');
    recordGrantFolder(root, repo.clone);
    const sup = new ShiftSupervisor({
      paths: runnerPaths(root),
      adapters: new Map(),
      ipc: new IpcServer(),
      config: { repoRoots: [repo.scanRoot] },
    } as never);
    const r = await (
      sup as unknown as {
        devopsGit(
          s: unknown,
          m: string,
          p: Record<string, unknown>,
        ): Promise<{ ok: boolean; error?: string }>;
      }
    ).devopsGit({ msg: { shiftId: 'x', agent: {} } }, 'git.fetch', { repo: repo.clone });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(
      'a folder opened for DevOps to write: the Guildwise app does not run git there',
    );
  });
});

describe('review 22-3 B1 and B2: every runner git entry point, and the runner’s own clones stay usable', () => {
  afterEach(() => configureDevopsWritten(null));

  const hygieneSpec = (localPath: string, remoteUrl: string) => ({
    repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    projectKey: 'TOY',
    projectName: 'Toy',
    name: 'toy',
    localPath,
    remoteUrl,
    workingBranch: 'main',
    branchSource: 'repo' as const,
    branchPrefix: 'aom/',
    finishedBranches: [],
    mainBranch: null,
    finishedCards: [],
  });

  it('B1: hygiene of a clone in a recorded folder is `missing` and runs no git; git() itself refuses there', async () => {
    const repo = makeRepo();
    const dataRoot = tmp('aom-gr-b1-');
    recordGrantFolder(dataRoot, repo.clone);
    configureDevopsWritten({ dataRoot, repoRoots: () => [repo.scanRoot] });
    const before = sh(repo.clone, 'git', ['rev-parse', 'origin/main']);
    // origin moves on: a fetch by hygiene would move origin/main
    const other = join(tmp(), 'other');
    sh(repo.root, 'git', ['clone', '-q', repo.origin, other]);
    sh(other, 'git', ['commit', '-q', '--allow-empty', '-m', 'theirs']);
    sh(other, 'git', ['push', '-q', 'origin', 'main']);
    const { result } = await hygieneRepo(hygieneSpec(repo.clone, repo.origin), [], {
      repoRoots: [repo.scanRoot],
    });
    expect(result.problem?.kind).toBe('missing');
    expect(result.problem?.detail).toContain('a folder DevOps could write');
    expect(sh(repo.clone, 'git', ['rev-parse', 'origin/main'])).toBe(before);
    const r = await git(repo.clone, ['status']);
    expect(r.exitCode).toBe(128);
    expect(r.stderr).toContain('a folder opened for DevOps to write');
    // a clone outside the record works as before
    expect((await git(other, ['status'])).exitCode).toBe(0);
  });

  it('B2: an empty code folder (or a folder above it) is never opened for DevOps; a new folder inside it is', () => {
    const home = realpathSync(tmp('aom-gr-b2-'));
    chmodSync(home, 0o755);
    const work = join(home, 'work');
    const code = join(work, 'code');
    mkdirSync(code, { recursive: true, mode: 0o755 });
    chmodSync(work, 0o755);
    chmodSync(code, 0o755);
    const ctx: GrantContext = {
      roots: [work],
      nl: {
        home,
        policyRoot: join(home, '.config', 'aom-runner'),
        worktrees: join(home, '.aom-runner', 'worktrees'),
        runnerRoot: join(home, '.aom-runner'),
      },
      avoid: [],
    };
    configureDevopsWritten({ dataRoot: tmp('aom-gr-b2d-'), repoRoots: () => [code] });
    expect(grantPrecheck(code, ctx)).toMatch(/the runner's code folder/);
    expect(grantPrecheck(work, ctx)).toMatch(/above the runner's code folder/);
    expect(grantPrecheck(join(code, 'guildwise-cloud'), ctx)).toBeNull();
  });

  it('B2: repo.clone never uses a DevOps-made target, and clones once the folder is gone', async () => {
    const origin = makeRepo();
    const root = tmp('aom-gr-root-');
    const dataRoot = tmp('aom-gr-b2c-');
    configureDevopsWritten({ dataRoot, repoRoots: () => [root] });
    const target = join(realpathSync(root), 'origin');
    mkdirSync(target);
    recordGrantFolder(dataRoot, target);
    const cloner = new RepoCloner({
      repoRoots: () => [root],
      exec: realExecutor,
      findExisting: async () => undefined,
      creator: { run: async () => ({ ok: false }) },
    });
    const payload = {
      requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b2',
      projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b3',
      projectKey: 'TOY',
      projectName: 'Toy',
      name: 'origin',
      remoteUrl: origin.origin,
    };
    const refused = await cloner.run(payload);
    expect(refused).toMatchObject({ ok: false, state: 'failed' });
    expect(refused.error).toContain(`DevOps made ${target} in a folder it could write`);
    // the owner removes the leftover: the record is dropped and the runner's own clone works and is used
    rmSync(target, { recursive: true });
    const cloned = await cloner.run(payload);
    expect(cloned).toMatchObject({ ok: true, state: 'cloned' });
    expect(grantFolders(dataRoot)).toEqual([]);
    expect((await git(target, ['status'])).exitCode).toBe(0);
  });
});
