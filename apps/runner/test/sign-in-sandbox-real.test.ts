import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sandboxCommand } from '../src/runs/sandbox.ts';
import { homeTemp } from './bin-home.ts';

/**
 * GWP-574 with the real bubblewrap (skipped without it): in a fake home, an agent's shell cannot list or read the sign-in
 * folders of the AI tools (default places, `*-gw-*` account folders, folders moved by CODEX_HOME / GEMINI_CLI_HOME /
 * XDG_*_HOME, an owner-chosen account folder) and still reads the rest of the home. No real credentials: marker files only.
 */
const bwrapOk =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { encoding: 'utf8' }).status === 0;

const KEYS = ['CODEX_HOME', 'GEMINI_CLI_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'] as const;
const saved: Record<string, string | undefined> = {};
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function marker(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'marker'), 'SECRET');
  return join(dir, 'marker');
}

describe.skipIf(!bwrapOk)('the run sandbox hides the sign-in folders (real bubblewrap)', () => {
  it('lists and reads none of them, and still reads an ordinary home folder', () => {
    const base = homeTemp('sif-');
    const home = join(base, 'home');
    const moved = join(base, 'moved');
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.CODEX_HOME = join(moved, 'codex');
    process.env.GEMINI_CLI_HOME = join(moved, 'gemini');
    process.env.XDG_CONFIG_HOME = join(moved, 'xdg-config');
    process.env.XDG_DATA_HOME = join(moved, 'xdg-data');
    const hidden = [
      join(home, '.gemini'),
      join(home, '.gemini-gw-a'),
      join(home, '.codex'),
      join(home, '.codex-gw-a'),
      join(home, '.claude-gw-a'),
      join(home, '.config/opencode'),
      join(home, '.local/share/opencode'),
      join(moved, 'codex'),
      join(moved, 'gemini/.gemini'),
      join(moved, 'xdg-config/opencode'),
      join(moved, 'xdg-data/opencode'),
      join(home, 'chosen/claude-account'),
    ].map((d) => ({ dir: d, file: marker(d) }));
    const open = marker(join(home, 'projects/x'));
    const runTmp = join(base, 'tmp');
    mkdirSync(runTmp);
    const spec = {
      runnerRoot: join(base, 'runner'),
      realHome: home,
      worktrees: [],
      cacheRoot: runTmp,
      runTmp,
      network: 'none' as const,
      signInDirs: [join(home, 'chosen/claude-account')],
    };
    const sh = (script: string) => {
      const c = sandboxCommand(spec, ['bash', '-c', script]);
      return spawnSync(c.cmd, c.args, { encoding: 'utf8' });
    };
    expect(sh(`cat '${open}'`).stdout).toBe('SECRET');
    for (const h of hidden) {
      const read = sh(`cat '${h.file}'`);
      expect(read.status, h.file).not.toBe(0);
      expect(read.stdout, h.file).not.toContain('SECRET');
      expect(sh(`ls '${h.dir}'`).stdout, h.dir).not.toContain('marker');
    }
  });
});
