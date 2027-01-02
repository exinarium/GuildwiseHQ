import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentBoxMode } from '../src/adapters/claude-code.ts';
import { scopedClaudeSandbox } from '../src/adapters/claude-scoped-box.ts';
import { harnessBwrapArgs, harnessMounts } from '../src/sandbox/harness-sandbox.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';

cleanupTmp();

/** A main clone with a card branch in a linked worktree. */
function clone() {
  const root = realpathSync(tmp('agent-box-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  sh(repo, 'git', ['init', '-q', '-b', 'main']);
  sh(repo, 'git', ['commit', '-q', '--allow-empty', '-m', 'a']);
  const card = join(root, 'card');
  sh(repo, 'git', ['worktree', 'add', '-q', '-b', 'card-1', card]);
  const common = join(repo, '.git');
  const admin = join(common, 'worktrees', 'card');
  const home = join(root, 'home');
  mkdirSync(home);
  return { root, card, common, admin, home };
}

function plan(c: ReturnType<typeof clone>, over: Partial<Parameters<typeof scopedClaudeSandbox>[0]>) {
  return scopedClaudeSandbox({
    cwd: c.card,
    cwdMode: { kind: 'writable' },
    sandbox: { home: c.home, scratch: c.home, tmp: c.home, configDir: c.home },
    claudeBin: process.execPath,
    aomReadPaths: [],
    toolchainReadDirs: [],
    readDirs: [],
    gitDirs: [c.common],
    mayCommit: true,
    ...over,
  });
}

const kindOf = (mounts: ReturnType<typeof harnessMounts>, dest: string) =>
  mounts.filter((m) => m.dest === dest).map((m) => m.kind);

describe('agentBoxMode', () => {
  it("a write scope boxes the session with that scope; no scope keeps the session's own launch path", () => {
    const scope = { dirs: ['/w/docs'], files: [] };
    expect(agentBoxMode({ scope })).toEqual({ kind: 'scope', scope });
    expect(agentBoxMode({ scope: null })).toBeNull();
  });
});

describe('the agent box mounts', () => {
  it('a role that does not move its branch gets its HEAD read-only, bound after the writable admin folder', () => {
    const c = clone();
    const mounts = harnessMounts(plan(c, {}));
    const head = join(c.admin, 'HEAD');
    expect(kindOf(mounts, c.admin)).toEqual(['bind']);
    expect(kindOf(mounts, head)).toEqual(['ro-bind']);
    const args = harnessBwrapArgs({
      ...plan(c, {}),
      proxySocket: join(c.root, 'p.sock'),
      bridgePort: 1,
    } as never);
    const adminAt = args.findIndex((a, i) => a === '--bind' && args[i + 1] === c.admin);
    const headAt = args.findIndex((a, i) => a === '--ro-bind' && args[i + 1] === head);
    expect(adminAt).toBeGreaterThan(-1);
    expect(headAt).toBeGreaterThan(adminAt);
    expect(args.slice(-2)).toEqual(['--remount-ro', '/']);
  });

  it('the builder keeps a writable HEAD; a session that does not commit has no writable git folder at all', () => {
    const c = clone();
    const builder = harnessMounts(plan(c, { movesBranch: true }));
    expect(kindOf(builder, join(c.admin, 'HEAD'))).toEqual([]);
    expect(kindOf(builder, join(c.common, 'refs'))).toEqual(['bind']);
    const reviewer = harnessMounts(plan(c, { cwdMode: { kind: 'readOnly' }, mayCommit: false }));
    expect(kindOf(reviewer, c.card)).toEqual(['ro-bind']);
    expect(kindOf(reviewer, c.common)).toEqual(['ro-bind']);
    expect(reviewer.filter((m) => m.kind === 'bind' && m.dest.startsWith(c.common))).toEqual([]);
  });

  it('the working folder: writable for an editing role, read-only with only the scope writable for a path-limited one', () => {
    const c = clone();
    mkdirSync(join(c.card, 'docs'));
    expect(kindOf(harnessMounts(plan(c, {})), c.card)).toEqual(['bind']);
    const scoped = harnessMounts(
      plan(c, { cwdMode: { kind: 'scope', scope: { dirs: [join(c.card, 'docs')], files: [] } } }),
    );
    expect(kindOf(scoped, c.card)).toEqual(['ro-bind']);
    expect(kindOf(scoped, join(c.card, 'docs'))).toEqual(['bind']);
  });

  it('the home, scratch, tmp and cache are writable; the rest of the account home is never bound', () => {
    const c = clone();
    const cache = join(c.root, 'cache');
    mkdirSync(cache);
    const mounts = harnessMounts(
      plan(c, {
        sandbox: { home: c.home, scratch: c.home, tmp: c.home, configDir: c.home, cacheRoot: cache },
      }),
    );
    expect(kindOf(mounts, c.home)).toContain('bind');
    expect(kindOf(mounts, cache)).toEqual(['bind']);
    expect(mounts.map((m) => m.dest)).not.toContain(c.root);
  });
});
