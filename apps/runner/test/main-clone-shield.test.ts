import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  lookupShieldBwrap,
  mainCloneShieldArgs,
  probeArgs,
  resetShieldProbe,
  resetShieldWarning,
  shieldAvailable,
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
const BWRAP = '/usr/bin/bwrap';
const base = {
  mainCloneShield: 'auto' as const,
  sandboxMode: 'required' as const,
  platform: 'linux' as const,
  bwrap: () => ({ ok: true as const, path: BWRAP, real: BWRAP }),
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
    expect(out.bin).toBe(BWRAP);
    expect(out.wrapped).toBe(true);
    expect(out.args.slice(-4)).toEqual(['--', '/usr/bin/claude', '-p', 'x']);
    expect(out).toMatchObject({ env: { A: '1' }, cwd: '/w', stdin: 's' });
  });

  it('probes and runs the bwrap found on the runner PATH; falls back with a warning when none is usable', async () => {
    const { c } = common();
    const probed: string[] = [];
    const probe = async (_r: string[], b: string) => {
      probed.push(b);
      return { ok: true as const };
    };
    const out = await shieldCommand(cmd, {
      ...base,
      gitDirs: [c],
      probe,
      bwrap: () => ({ ok: true, path: '/opt/bw/bwrap', real: '/opt/bw/bwrap' }),
    });
    expect(probed).toEqual(['/opt/bw/bwrap']);
    expect(out.bin).toBe('/opt/bw/bwrap');
    const warns: string[] = [];
    const none = await shieldCommand(cmd, {
      ...base,
      gitDirs: [c],
      probe,
      bwrap: () => ({ ok: false, reason: 'not found on PATH' }),
      warn: (m) => warns.push(m),
    });
    expect(none).toBe(cmd);
    expect(probed).toHaveLength(1);
    expect(warns[0]).toContain('bwrap not usable: not found on PATH');
  });

  it('lookupShieldBwrap refuses a bwrap under a temp folder and an empty PATH', () => {
    const d = mkdtempSync(join(tmpdir(), 'path-bwrap-'));
    dirs.push(d);
    writeFileSync(join(d, 'bwrap'), '#!/bin/sh\n');
    chmodSync(join(d, 'bwrap'), 0o755);
    expect(lookupShieldBwrap(d).ok).toBe(false);
    expect(lookupShieldBwrap('').ok).toBe(false);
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

  it('probes the clone roots it would overlay, and warns once per clone', async () => {
    const one = common();
    const bare = common('bare');
    const seen: string[][] = [];
    const probe = async (roots: string[]) => {
      seen.push(roots);
      return roots.includes(bare.root)
        ? { ok: false as const, reason: 'overlay refused' }
        : { ok: true as const };
    };
    const warns: string[] = [];
    const a = await shieldCommand(cmd, {
      ...base,
      gitDirs: [one.c, one.c],
      probe,
      warn: (m) => warns.push(m),
    });
    const b = await shieldCommand(cmd, { ...base, gitDirs: [bare.c], probe, warn: (m) => warns.push(m) });
    const c = await shieldCommand(cmd, { ...base, gitDirs: [bare.c], probe, warn: (m) => warns.push(m) });
    expect(seen[0]).toEqual([one.root]);
    expect(seen[1]).toEqual([bare.root]);
    expect(a.bin).toBe(BWRAP);
    expect(b).toBe(cmd);
    expect(c).toBe(cmd);
    expect(warns).toHaveLength(1);
  });
});

describe('shieldAvailable', () => {
  afterEach(() => resetShieldProbe());

  /** A fake bwrap: prints a version, logs every call, and refuses an overlay of a folder named `refuse-*`. */
  function fakeBwrap(): { bin: string; calls: () => string[] } {
    const d = mkdtempSync(join(tmpdir(), 'fake-bwrap-'));
    dirs.push(d);
    const log = join(d, 'calls');
    writeFileSync(log, '');
    const bin = join(d, 'bwrap');
    writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "bubblewrap 0.11.0"; exit 0; fi\necho "$*" >> "${log}"\ncase "$*" in *refuse-*) echo "overlay: wrong fs type" >&2; exit 1;; esac\nexit 0\n`,
    );
    chmodSync(bin, 0o755);
    return { bin, calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
  }

  it('probes an overlay of the clone root itself, once per filesystem', async () => {
    const f = fakeBwrap();
    const { root } = common();
    expect(await shieldAvailable(f.bin, [root])).toEqual({ ok: true });
    expect(await shieldAvailable(f.bin, [root])).toEqual({ ok: true });
    const calls = f.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(probeArgs(f.bin, root).join(' '));
  });

  it('fails, naming the root, when the clone filesystem cannot be an overlay lower layer', async () => {
    const f = fakeBwrap();
    const parent = mkdtempSync(join(tmpdir(), 'refuse-'));
    dirs.push(parent);
    const r = await shieldAvailable(f.bin, [parent]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain('wrong fs type');
      expect(r.reason).toContain(parent);
    }
  });

  it('fails when bwrap is missing or too old', async () => {
    expect(await shieldAvailable('/nonexistent/bwrap', ['/tmp'])).toEqual({
      ok: false,
      reason: 'bwrap is not installed',
    });
    resetShieldProbe();
    const d = mkdtempSync(join(tmpdir(), 'old-bwrap-'));
    dirs.push(d);
    const bin = join(d, 'bwrap');
    writeFileSync(bin, '#!/bin/sh\necho "bubblewrap 0.8.0"\n');
    chmodSync(bin, 0o755);
    const r = await shieldAvailable(bin, ['/tmp']);
    expect(r.ok).toBe(false);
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
