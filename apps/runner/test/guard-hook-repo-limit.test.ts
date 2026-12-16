import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deleteRootsFor,
  type GuardConfig,
  type GuardDeps,
  loadGuardConfig,
  runGuardHook,
} from '../src/devops/guard.ts';
import {
  accessFile,
  fileAccessStore,
  type GitHubAccess,
  type HostAccess,
  type LimitMode,
  readGuardLimit,
} from '../src/forge/github-access.ts';
import { bindRepoLimit, guardGitHubLimit, LIMIT_LABELS } from '../src/forge/repo-limit.ts';

/**
 * The live DevOps guard is the separate `aom devops-guard` process: nothing is bound there. These tests bind the record
 * only to build the guard configuration (as the runner does at session start), unbind it, write the configuration to a
 * file, load it as the hook does and judge the command through `runGuardHook`.
 */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'guard-limit-'));
});
afterEach(() => {
  bindRepoLimit(null);
  rmSync(dir, { recursive: true, force: true });
});

function host(mode: LimitMode, over: Partial<HostAccess> = {}): HostAccess {
  return {
    connected: true,
    account: { login: 'sam', id: 7 },
    limit: { mode, repos: mode === 'chosen' ? [{ fullName: 'acme/picked' }] : [] },
    created: [{ fullName: 'sam/made-here' }],
    owners: ['sam', 'acme'],
    defaultOwner: 'sam',
    updatedAt: '2026-12-16T00:00:00Z',
    ...over,
  };
}

const record = (mode: LimitMode, over: Partial<HostAccess> = {}): GitHubAccess => ({
  version: 1,
  hosts: { 'github.com': host(mode, over) },
});

const ROOT = '/home/u/.aom-runner';
const CWD = `${ROOT}/worktrees/TOY-ab12cd34/TOY-1`;

function baseCfg(): GuardConfig {
  return {
    sessionRef: 'shift-1',
    kind: 'shift',
    deleteRoots: deleteRootsFor(ROOT, '/tmp'),
    home: '/home/u',
    protectedBranches: [],
    approvedCommands: [],
  };
}

/** The runner at session start: its record bound, the guard configuration written to a file; then unbound. */
function sessionConfigFile(access: GitHubAccess | 'none' | 'garbage'): string {
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  if (access === 'garbage') writeFileSync(accessFile(dataDir), '{not json');
  else if (access !== 'none') fileAccessStore(dataDir).write(access);
  bindRepoLimit(fileAccessStore(dataDir), "Sam's PC");
  const githubLimit = guardGitHubLimit();
  bindRepoLimit(null);
  const cfg: GuardConfig = { ...baseCfg(), ...(githubLimit ? { githubLimit } : {}) };
  const file = join(dir, 'guard.json');
  writeFileSync(file, JSON.stringify(cfg));
  return file;
}

async function judge(
  cfgFile: string,
  command: string,
  deps: GuardDeps = {},
): Promise<{ denied: boolean; reason: string }> {
  const r = await runGuardHook({
    stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: CWD }),
    cfg: loadGuardConfig(cfgFile),
    report: async () => true,
    deps,
  });
  if (!r.stdout) return { denied: false, reason: '' };
  const out = JSON.parse(r.stdout) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  return {
    denied: out.hookSpecificOutput.permissionDecision === 'deny',
    reason: out.hookSpecificOutput.permissionDecisionReason,
  };
}

const originOutside: GuardDeps = { originUrl: () => 'https://github.com/acme/secret.git' };

describe('the devops-guard hook process keeps the GitHub limit (nothing bound in it)', () => {
  for (const mode of ['created', 'chosen'] as const) {
    it(`limit ${mode}: git push and gh repo clone outside it are refused, naming the repository and the limit`, async () => {
      const file = sessionConfigFile(record(mode));
      const push = await judge(file, 'git push https://github.com/acme/secret.git main');
      expect(push.denied).toBe(true);
      expect(push.reason).toContain('(repo_limit)');
      expect(push.reason).toContain(
        `acme/secret is outside where the team may work on GitHub: ${LIMIT_LABELS[mode]}`,
      );
      expect((await judge(file, 'gh repo clone acme/secret')).denied).toBe(true);
      expect((await judge(file, 'git clone git@github.com:acme/secret.git')).denied).toBe(true);
      expect((await judge(file, 'gh repo create acme/new --private')).denied).toBe(true);
      expect((await judge(file, 'git push origin main', originOutside)).denied).toBe(true);
    });
  }

  it('allows what is inside the limit, and everything under limit all', async () => {
    let file = sessionConfigFile(record('created'));
    expect((await judge(file, 'git push https://github.com/sam/made-here.git main')).denied).toBe(false);
    expect((await judge(file, 'gh repo create sam/new --private')).denied).toBe(false);
    file = sessionConfigFile(record('chosen'));
    expect((await judge(file, 'gh repo clone acme/picked')).denied).toBe(false);
    file = sessionConfigFile(record('all'));
    expect((await judge(file, 'gh repo clone acme/secret')).denied).toBe(false);
    expect((await judge(file, 'git push origin main', originOutside)).denied).toBe(false);
  });

  it('after disconnect every GitHub git command gets the not-connected message', async () => {
    const file = sessionConfigFile(record('all', { connected: false }));
    const r = await judge(file, 'git push https://github.com/sam/made-here.git main');
    expect(r.denied).toBe(true);
    expect(r.reason).toContain("GitHub is not connected on Sam's PC");
  });

  it('legacy mode (no record): the configuration has no limit and nothing changes', async () => {
    const file = sessionConfigFile('none');
    expect(loadGuardConfig(file).githubLimit).toBeUndefined();
    expect((await judge(file, 'gh repo clone acme/secret')).denied).toBe(false);
  });

  it('reads the record fresh: a limit widened after the session started applies', async () => {
    const file = sessionConfigFile(record('created'));
    expect((await judge(file, 'gh repo clone acme/secret')).denied).toBe(true);
    fileAccessStore(join(dir, 'data')).write(record('all'));
    expect((await judge(file, 'gh repo clone acme/secret')).denied).toBe(false);
  });

  it('uses the snapshot when the hook cannot read the record file', async () => {
    const file = sessionConfigFile(record('created'));
    const hidden: GuardDeps = {
      readLimitFile: () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    expect((await judge(file, 'gh repo clone acme/secret', hidden)).denied).toBe(true);
    expect((await judge(file, 'gh repo clone sam/made-here', hidden)).denied).toBe(false);
  });

  it('fails closed: an unreadable record at session start refuses every GitHub command', async () => {
    const file = sessionConfigFile('garbage');
    const cfg = loadGuardConfig(file);
    expect(cfg.githubLimit).toMatchObject({ snapshot: null });
    const r = await judge(file, 'gh repo clone sam/made-here', {
      readLimitFile: () => {
        throw new Error('EACCES');
      },
    });
    expect(r.denied).toBe(true);
    expect(r.reason).toContain('could not be read');
    // the file itself is still garbage: refused when read fresh too
    expect((await judge(file, 'gh repo clone sam/made-here')).denied).toBe(true);
  });

  it('fails closed: a limit section that is there but not valid refuses', async () => {
    const file = join(dir, 'guard.json');
    for (const githubLimit of [null, 'x', { snapshot: { version: 9 } }]) {
      writeFileSync(file, JSON.stringify({ ...baseCfg(), githubLimit }));
      const r = await judge(file, 'git push https://github.com/sam/made-here.git main');
      expect(r.denied).toBe(true);
      expect(r.reason).toContain('(repo_limit)');
    }
    expect(readGuardLimit(undefined).kind).toBe('unreadable');
  });
});
