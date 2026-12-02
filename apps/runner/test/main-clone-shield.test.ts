import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mainCloneShieldArgs,
  resetShieldWarning,
  shieldCommand,
  versionAtLeast,
} from '../src/sandbox/main-clone-shield.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => resetShieldWarning());

function common(name = '.git'): { root: string; c: string } {
  const root = mkdtempSync(join(tmpdir(), 'shield-'));
  dirs.push(root);
  const c = name === '.git' ? join(root, '.git') : root;
  for (const p of ['objects/info', 'refs', 'logs', 'worktrees']) mkdirSync(join(c, p), { recursive: true });
  return { root, c };
}

const ok = async () => ({ ok: true as const });
const cmd = { bin: '/usr/bin/claude', args: ['-p', 'x'], env: { A: '1' }, cwd: '/w', stdin: 's' };
const base = {
  mainCloneShield: 'auto' as const,
  sandboxMode: 'required' as const,
  platform: 'linux' as const,
};

describe('mainCloneShieldArgs', () => {
  it('overlays the root, binds the real parts, then the info overlay, in order', () => {
    const { root, c } = common();
    expect(mainCloneShieldArgs({ gitDirs: [c] })).toEqual([
      '--dev-bind',
      '/',
      '/',
      '--overlay-src',
      root,
      '--tmp-overlay',
      root,
      '--bind',
      `${c}/objects`,
      `${c}/objects`,
      '--bind',
      `${c}/refs`,
      `${c}/refs`,
      '--bind',
      `${c}/logs`,
      `${c}/logs`,
      '--bind',
      `${c}/worktrees`,
      `${c}/worktrees`,
      '--overlay-src',
      `${c}/objects/info`,
      '--tmp-overlay',
      `${c}/objects/info`,
      '--die-with-parent',
    ]);
  });

  it('handles a bare common dir, duplicates and two clones', () => {
    const bare = common('bare');
    const two = common();
    const args = mainCloneShieldArgs({ gitDirs: [bare.c, bare.c, two.c] }) as string[];
    expect(args.filter((a) => a === '--tmp-overlay')).toHaveLength(4);
    expect(args).toContain(bare.root);
    expect(args).not.toContain(join(two.root, '.git', 'config'));
    expect(args.at(-1)).toBe('--die-with-parent');
  });

  it('skips parts that do not exist and returns nothing without a common dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'shield-'));
    dirs.push(root);
    mkdirSync(join(root, '.git', 'objects'), { recursive: true });
    const args = mainCloneShieldArgs({ gitDirs: [join(root, '.git')] }) as string[];
    expect(args.filter((a) => a === '--bind')).toHaveLength(1);
    expect(mainCloneShieldArgs({ gitDirs: [] })).toBeUndefined();
  });
});

describe('shieldCommand', () => {
  it('wraps the command and keeps env, cwd and stdin', async () => {
    const { c } = common();
    const out = await shieldCommand(cmd, { ...base, gitDirs: [c], probe: ok });
    expect(out.bin).toBe('bwrap');
    expect(out.args.slice(-4)).toEqual(['--', '/usr/bin/claude', '-p', 'x']);
    expect(out).toMatchObject({ env: { A: '1' }, cwd: '/w', stdin: 's' });
  });

  it('does not apply on macOS, with the shield off, the sandbox off, or without a linked worktree', async () => {
    const { c } = common();
    for (const o of [
      { ...base, platform: 'darwin' as const, gitDirs: [c] },
      { ...base, mainCloneShield: 'off' as const, gitDirs: [c] },
      { ...base, sandboxMode: 'off' as const, gitDirs: [c] },
      { ...base, gitDirs: [] },
    ])
      expect(await shieldCommand(cmd, { ...o, probe: ok })).toBe(cmd);
  });

  it('falls back with one warning when the probe fails', async () => {
    const { c } = common();
    const warns: string[] = [];
    const probe = async () => ({ ok: false as const, reason: 'nested bwrap does not start' });
    const a = await shieldCommand(cmd, { ...base, gitDirs: [c], probe, warn: (m) => warns.push(m) });
    const b = await shieldCommand(cmd, { ...base, gitDirs: [c], probe, warn: (m) => warns.push(m) });
    expect(a).toBe(cmd);
    expect(b).toBe(cmd);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('main-clone shield unavailable (nested bwrap does not start)');
  });
});

describe('versionAtLeast', () => {
  it('compares bwrap versions', () => {
    expect(versionAtLeast('bubblewrap 0.9.0', [0, 9])).toBe(true);
    expect(versionAtLeast('bubblewrap 0.11.0', [0, 9])).toBe(true);
    expect(versionAtLeast('bubblewrap 0.8.0', [0, 9])).toBe(false);
    expect(versionAtLeast('nonsense', [0, 9])).toBe(false);
  });
});
