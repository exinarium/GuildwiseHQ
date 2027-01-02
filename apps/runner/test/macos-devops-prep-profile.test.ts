import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { macGitPointers } from '../src/box/macos-launch.ts';
import { MAC_GIT_SIGN_IN_ENTRIES, type MacProfileInput, macDevopsProfile } from '../src/box/macos-profile.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { tmp } from './helpers.ts';

/**
 * GWP-584 part 5: the Seatbelt profile of a DevOps release prep on Claude Code, as text (the real Mac check is the owner's):
 * no git sign-in is readable, the worktree's git pointer is never writable, the work is still allowed, and every other
 * profile is unchanged.
 */
const HOME = '/Users/owner';
const WT = '/data/worktrees/release-prep-1';
const base: MacProfileInput = {
  level: 'outer',
  home: HOME,
  readPaths: ['/data/agents/a1', '/data/repos/p1'],
  writePaths: [WT, '/data/agents/a1/home', '/data/agents/a1/tmp'],
  proxyPort: 4000,
  ipcSocket: '/data/ipc.sock',
};
const prep: MacProfileInput = { ...base, releasePrep: { gitPointers: [`${WT}/.git`] } };
const lines = (p: string): string[] => p.trim().split('\n');
const lastIndex = (ls: string[], f: (l: string) => boolean): number => ls.map(f).lastIndexOf(true);

describe('GWP-584: the macOS release prep profile', () => {
  it('denies writing the worktree git pointer, after the write allow that holds the worktree', () => {
    const ls = lines(macDevopsProfile(prep));
    const allow = ls.findIndex((l) => l.startsWith('(allow file-write*') && l.includes(`"${WT}"`));
    const deny = ls.indexOf(`(deny file-write* (subpath "${WT}/.git"))`);
    expect(allow).toBeGreaterThan(-1);
    expect(deny).toBeGreaterThan(allow);
  });

  it('denies reading every git sign-in, after the last read allow, and the allow lists neither .ssh nor .gitconfig', () => {
    const ls = lines(macDevopsProfile(prep));
    const deny = ls.findIndex(
      (l) => l.startsWith('(deny file-read*') && l.includes(`"${HOME}/.git-credentials"`),
    );
    expect(deny).toBeGreaterThan(lastIndex(ls, (l) => l.startsWith('(allow file-read*')));
    for (const e of MAC_GIT_SIGN_IN_ENTRIES) expect(ls[deny]).toContain(`(subpath "${HOME}/${e}")`);
    const allowRead = ls.find((l) => l.startsWith('(allow file-read* (subpath "/usr")')) as string;
    expect(allowRead).not.toContain(`${HOME}/.ssh`);
    expect(allowRead).not.toContain(`${HOME}/.gitconfig`);
  });

  it('still allows the work: the worktree, the box home and tmp are writable, the clone and agent folders readable', () => {
    const p = macDevopsProfile(prep);
    expect(p).toContain(`(subpath "${WT}") (subpath "/data/agents/a1/home") (subpath "/data/agents/a1/tmp")`);
    const allowRead = lines(p).find((l) => l.startsWith('(allow file-read* (subpath "/usr")')) as string;
    expect(allowRead).toContain('(subpath "/data/repos/p1")');
    expect(allowRead).toContain('(subpath "/data/agents/a1")');
    expect(p).toContain('(allow network-outbound (remote ip "localhost:4000"))');
  });

  it('is outer only: the inner level with a release prep throws', () => {
    expect(() => macDevopsProfile({ ...prep, level: 'inner' })).toThrow(/outer box/);
  });

  it('the plain outer profile is unchanged: it reads .ssh and .gitconfig and has no pointer or sign-in deny', () => {
    const p = macDevopsProfile(base);
    expect(p).toContain(`(subpath "${HOME}/.ssh") (subpath "${HOME}/.gitconfig")`);
    expect(p).not.toContain('.git-credentials');
    expect(p).not.toContain(`${WT}/.git`);
    // the same text as before the release prep input existed: no line differs from the prep profile but the two additions
    // (the parent folders' metadata line follows the read list, which has no ~/.ssh in a prep: left out of the comparison)
    const noMeta = (ls: string[]) => ls.filter((l) => !l.startsWith('(allow file-read-metadata'));
    const extra = noMeta(lines(macDevopsProfile(prep))).filter((l) => !lines(p).includes(l));
    expect(extra).toHaveLength(3);
    expect(macDevopsProfile({ ...base, level: 'inner' })).not.toContain(`${HOME}/.ssh`);
  });

  it('macGitPointers: the .git pointer of a real linked worktree, both spellings, only paths inside it', () => {
    const root = realpathSync(tmp('aom-mac-prep-'));
    const repo = join(root, 'repo');
    const run = (...a: string[]) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    spawnSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'a'), 'a\n');
    run('add', '-A');
    run('-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '-m', 'init');
    const wt = join(root, 'wt');
    run('worktree', 'add', '-q', '-b', 'prep', wt);
    const ptrs = macGitPointers(wt);
    expect(ptrs).toContain(join(wt, '.git'));
    for (const p of ptrs) expect(p === wt || p.startsWith(`${wt}/`)).toBe(true);
    // a symlinked spelling (macOS: /var -> /private/var) lists both
    const spelled = macGitPointers('/var/x/wt', (p) => p.replace('/var/', '/private/var/'));
    expect(spelled).toEqual(['/var/x/wt/.git', '/private/var/x/wt/.git']);
  });
});

describe('GWP-584: a DevOps release prep on Claude Code is no longer refused on macOS', () => {
  // host-independent: platform, home and the Seatbelt check are injected, so Linux CI and a Mac give the same result
  it('reaches the Seatbelt start (stops at the injected Seatbelt check), not the old refusal', async () => {
    const t = tmp();
    const adapter = new ClaudeCodeAdapter(
      // never looked up: the checked binary is stubbed below
      ClaudeRuntimeConfigSchema.parse({ bin: '/nonexistent/claude' }),
      runnerPaths(t),
      {
        platform: 'darwin',
        home: join(t, 'home'),
        macBoxMissing: () => 'stub: no sandbox-exec',
      } as never,
    );
    // the checked binary is not what is tested here (a root-owned path is needed on a real computer)
    Object.assign(adapter, {
      boxedBin: () => ({ path: '/nonexistent/claude', real: '/nonexistent/claude' }),
    });
    const dir = join(t, 'worktrees', 'prep');
    mkdirSync(dir, { recursive: true });
    const input = {
      shiftId: 's1',
      kind: 'release_prep',
      cwd: dir,
      agent: { isDevops: true, model: 'm' },
      sandbox: { configDir: dir, home: join(t, 'agents', 'a1', 'home'), tmp: join(t, 'tmp') },
      boxRequestId: 'prep-s1',
      releasePrepBox: { worktree: dir, clone: dir },
    };
    const start = (
      adapter as unknown as { startBoxedSession: (i: object, a: unknown) => Promise<unknown> }
    ).startBoxedSession.bind(adapter);
    const err = await start(input, { main: true }).then(
      () => '',
      (e: Error) => e.message,
    );
    expect(err).not.toMatch(/release prep runs only in the runner's safety box on Linux/);
    expect(err).toBe('the DevOps safety box cannot start on this computer: stub: no sandbox-exec');
  });
});
