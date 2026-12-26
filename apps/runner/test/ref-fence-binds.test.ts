import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { branchRefFence, stableRefFence } from '../src/git/harden.ts';
import { harnessMounts } from '../src/sandbox/harness-sandbox.ts';
import { mainCloneShieldArgs, shieldCommand } from '../src/sandbox/main-clone-shield.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-480: a main clone with the card's own branch in a linked worktree and two sibling branches under the same namespace.
 * `x-2b` is deleted after the fence was listed, as when another card is merged while a shift runs.
 */
function clone() {
  const root = realpathSync(tmp('fence-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  sh(repo, 'git', ['init', '-q', '-b', 'main']);
  sh(repo, 'git', ['commit', '-q', '--allow-empty', '-m', 'a']);
  sh(repo, 'git', ['branch', 'guildwise/x-2a']);
  sh(repo, 'git', ['branch', 'guildwise/x-2b']);
  const card = join(root, 'card');
  sh(repo, 'git', ['worktree', 'add', '-q', '-b', 'guildwise/x-1', card]);
  const common = join(repo, '.git');
  const heads = join(common, 'refs', 'heads');
  return { repo, card, common, heads };
}

describe('the branch fence is a one-shot bind that never plants', () => {
  it('the shield binds the other branches read-only with --ro-bind-try, after the refs bind', () => {
    const { card, common, heads } = clone();
    const args = mainCloneShieldArgs({ gitDirs: [common], cwd: card }) as string[];
    const refsBind = args.findIndex((a, i) => a === '--bind' && args[i + 1] === join(common, 'refs'));
    expect(refsBind).toBeGreaterThan(-1);
    for (const p of branchRefFence(card)) {
      const at = args.findIndex((a, i) => a === '--ro-bind-try' && args[i + 1] === p && args[i + 2] === p);
      expect(at, p).toBeGreaterThan(refsBind);
    }
    expect(args).toContain(join(heads, 'guildwise', 'x-2a'));
    expect(args).not.toContain(join(heads, 'guildwise', 'x-1'));
    // no plain bind of anything under refs/heads: a missing target would become a host file
    const plain = args.filter(
      (a, i) => (args[i - 1] === '--bind' || args[i - 1] === '--ro-bind') && a.startsWith(heads),
    );
    expect(plain).toEqual([]);
    expect(args.at(-1)).toBe('--die-with-parent');
  });

  it('a branch deleted on the host is not in the next shield args, and listing creates nothing', () => {
    const { repo, card, common, heads } = clone();
    const gone = join(heads, 'guildwise', 'x-2b');
    expect(branchRefFence(card)).toContain(gone);
    sh(repo, 'git', ['branch', '-D', 'guildwise/x-2b']);
    const args = mainCloneShieldArgs({ gitDirs: [common], cwd: card }) as string[];
    expect(args).not.toContain(gone);
    expect(existsSync(gone)).toBe(false);
    expect(sh(repo, 'git', ['for-each-ref', '--format=%(refname)'])).not.toContain('x-2b');
  });

  it('without cwd the shield args are unchanged (no branch fence)', () => {
    const { common } = clone();
    expect(mainCloneShieldArgs({ gitDirs: [common] })).not.toContain('--ro-bind-try');
  });

  it('shieldCommand passes cwd through to the args', async () => {
    const { card, common } = clone();
    const out = await shieldCommand(
      { bin: '/usr/bin/claude', args: [] },
      {
        gitDirs: [common],
        cwd: card,
        mainCloneShield: 'auto',
        sandboxMode: 'required',
        platform: 'linux',
        probe: async () => ({ ok: true }),
        bwrap: () => ({ ok: true, path: '/usr/bin/bwrap', real: '/usr/bin/bwrap' }),
      },
    );
    expect(out.args).toContain('--ro-bind-try');
    for (const p of branchRefFence(card)) expect(out.args).toContain(p);
  });

  it('the shield fallback warning says the other branches are not OS-fenced', async () => {
    const { card } = clone();
    const { common } = clone();
    const warns: string[] = [];
    await shieldCommand(
      { bin: '/usr/bin/claude', args: [] },
      {
        gitDirs: [common, join(card, 'unused-git-dir')],
        cwd: card,
        mainCloneShield: 'auto',
        sandboxMode: 'required',
        platform: 'linux',
        warn: (m) => warns.push(m),
        bwrap: () => ({ ok: false, reason: 'not found on PATH' }),
      },
    );
    expect(warns.join('\n')).toContain('the other branches are not OS-fenced');
  });

  it('the harness box binds the whole ref fence as optional (--ro-bind-try) mounts, never a missing path', () => {
    const { repo, card, common, heads } = clone();
    sh(repo, 'git', ['branch', '-D', 'guildwise/x-2b']);
    const home = tmp('h-');
    const mounts = harnessMounts({
      cwd: card,
      readOnlyCwd: false,
      home,
      tmp: home,
      scratch: home,
      writable: [],
      readonly: [],
      readDirs: [],
      gitDirs: [common],
      mayCommit: true,
    } as never);
    const fence = mounts.filter((m) => m.optional);
    expect(fence.map((m) => m.dest)).toEqual(
      expect.arrayContaining([...stableRefFence(card), ...branchRefFence(card)]),
    );
    for (const m of fence) {
      expect(m.kind).toBe('ro-bind');
      expect(existsSync(m.dest), m.dest).toBe(true);
    }
    expect(mounts.map((m) => m.dest)).not.toContain(join(heads, 'guildwise', 'x-2b'));
    expect(existsSync(join(heads, 'guildwise', 'x-2b'))).toBe(false);
  });
});
