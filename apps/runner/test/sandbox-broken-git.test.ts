import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox, sandboxFor } from '../src/sandbox/sandbox.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();
const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a2';

async function setup() {
  const paths = runnerPaths(tmp());
  const sb = sandboxFor(paths, A);
  mkdirSync(sb.scratch, { recursive: true });
  mkdirSync(sb.home, { recursive: true });
  return { paths, sb };
}

describe('ensureSandbox repairs a broken .git at an agent folder root', () => {
  it('removes an empty scratch/.git', async () => {
    const { paths, sb } = await setup();
    mkdirSync(join(sb.scratch, '.git'));
    await ensureSandbox(paths, A, 'A');
    expect(existsSync(join(sb.scratch, '.git'))).toBe(false);
  });

  it('moves a non-empty .git without HEAD aside, keeping its content', async () => {
    const { paths, sb } = await setup();
    mkdirSync(join(sb.scratch, '.git'));
    writeFileSync(join(sb.scratch, '.git', 'junk'), 'x');
    await ensureSandbox(paths, A, 'A');
    expect(existsSync(join(sb.scratch, '.git'))).toBe(false);
    const moved = readdirSync(sb.scratch).find((n) => n.startsWith('.git.broken-'));
    expect(moved).toBeDefined();
    expect(existsSync(join(sb.scratch, moved as string, 'junk'))).toBe(true);
  });

  it('leaves a scratch/.git as it is when the caller owns it (keepScratchGit), but still repairs home', async () => {
    const { paths, sb } = await setup();
    mkdirSync(join(sb.scratch, '.git', 'info'), { recursive: true });
    mkdirSync(join(sb.home, '.git'));
    await ensureSandbox(paths, A, 'A', null, undefined, { keepScratchGit: true });
    expect(existsSync(join(sb.scratch, '.git', 'info'))).toBe(true);
    expect(readdirSync(sb.scratch).some((n) => n.startsWith('.git.broken-'))).toBe(false);
    expect(existsSync(join(sb.home, '.git'))).toBe(false);
  });

  it('adds hooks to a repository that has HEAD and config but no hooks', async () => {
    const { paths, sb } = await setup();
    mkdirSync(join(sb.scratch, '.git'));
    writeFileSync(join(sb.scratch, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(sb.scratch, '.git', 'config'), '[core]\n');
    await ensureSandbox(paths, A, 'A');
    expect(existsSync(join(sb.scratch, '.git', 'hooks'))).toBe(true);
    expect(existsSync(join(sb.scratch, '.git', 'HEAD'))).toBe(true);
    expect(existsSync(join(sb.scratch, '.git', 'config'))).toBe(true);
  });

  it('moves aside a .git left by a cut-off git init (HEAD but no config), keeping its content', async () => {
    const { paths, sb } = await setup();
    mkdirSync(join(sb.scratch, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(sb.scratch, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(sb.scratch, '.git', 'description'), 'Unnamed repository\n');
    await ensureSandbox(paths, A, 'A');
    expect(existsSync(join(sb.scratch, '.git'))).toBe(false);
    const moved = readdirSync(sb.scratch).find((n) => n.startsWith('.git.broken-'));
    expect(moved).toBeDefined();
    expect(readdirSync(join(sb.scratch, moved as string)).sort()).toEqual(['HEAD', 'description', 'refs']);
    expect(existsSync(join(sb.scratch, moved as string, 'config'))).toBe(false);
  });

  it('moves aside a .git with HEAD and hooks but no config', async () => {
    const { paths, sb } = await setup();
    mkdirSync(join(sb.scratch, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(sb.scratch, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await ensureSandbox(paths, A, 'A');
    expect(existsSync(join(sb.scratch, '.git'))).toBe(false);
    const moved = readdirSync(sb.scratch).find((n) => n.startsWith('.git.broken-'));
    expect(moved).toBeDefined();
    expect(readdirSync(join(sb.scratch, moved as string)).sort()).toEqual(['HEAD', 'hooks']);
  });

  it('leaves a valid repository, a .git file and a .git symlink untouched, and covers home', async () => {
    const { paths, sb } = await setup();
    mkdirSync(join(sb.scratch, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(sb.scratch, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(sb.scratch, '.git', 'config'), '[core]\n');
    writeFileSync(join(sb.home, '.git'), 'gitdir: /elsewhere\n');
    await ensureSandbox(paths, A, 'A');
    expect(readdirSync(join(sb.scratch, '.git')).sort()).toEqual(['HEAD', 'config', 'hooks']);
    expect(readdirSync(sb.home).some((n) => n.startsWith('.git.broken-'))).toBe(false);
    expect(existsSync(join(sb.home, '.git'))).toBe(true);
  });

  it('leaves a .git symlink alone and is idempotent; home empty .git is removed', async () => {
    const { paths, sb } = await setup();
    symlinkSync(join(sb.home), join(sb.scratch, '.git'));
    mkdirSync(join(sb.home, '.git'));
    await ensureSandbox(paths, A, 'A');
    await ensureSandbox(paths, A, 'A');
    expect(existsSync(join(sb.home, '.git'))).toBe(false);
    expect(readdirSync(sb.scratch)).toContain('.git');
  });
});
