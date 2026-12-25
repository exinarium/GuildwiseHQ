import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it, vi } from 'vitest';
import { type ScopedVault, scopedVaultHidden, vaultSiblingMasks } from '../src/adapters/claude-policy.ts';
import { launchInHarnessSandbox } from '../src/adapters/harness-session.ts';
import {
  type HarnessMountInput,
  type HarnessSandboxInput,
  harnessBwrapArgs,
  harnessMounts,
  proxyEnv,
} from '../src/sandbox/harness-sandbox.ts';
import { homeTemp } from './bin-home.ts';

/**
 * GWP-658: a card shift in the runner's box (opencode, Gemini CLI, Codex, Claude Code path-limited) reads the organization
 * vault without the other projects' folders and without the clone's `.git` (`scopedVaultHidden`), with the CLI's own file
 * access and with its shell alike.
 */
let rootDir = '';
const R = (): string => {
  rootDir ||= realpathSync(homeTemp('hsv-'));
  return rootDir;
};

const B_MARKER = 'PROJECT-B-SECRET-NOTES';
const GIT_MARKER = 'VAULT-GIT-HEAD-MARKER';

/** projects/a (own), projects/b (with a secret file), projects/c, org/, README.md, .git, and links into projects/b. */
function vault(name: string): { dir: string; v: ScopedVault } {
  const dir = join(R(), name, 'vault');
  mkdirSync(join(dir, 'projects', 'a'), { recursive: true });
  mkdirSync(join(dir, 'projects', 'b'), { recursive: true });
  mkdirSync(join(dir, 'projects', 'c'), { recursive: true });
  mkdirSync(join(dir, 'org'), { recursive: true });
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, 'projects', 'a', 'PROJECT.md'), 'OWN-PROJECT-A');
  writeFileSync(join(dir, 'projects', 'b', 'notes.md'), B_MARKER);
  writeFileSync(join(dir, 'projects', 'b', '.env'), 'B_TOKEN=1');
  writeFileSync(join(dir, 'projects', 'c', 'c.md'), 'PROJECT-C');
  writeFileSync(join(dir, 'org', 'x.md'), 'SHARED-ORG');
  writeFileSync(join(dir, 'README.md'), 'SHARED-README');
  writeFileSync(join(dir, '.git', 'HEAD'), GIT_MARKER);
  symlinkSync('projects/b', join(dir, 'shortcut'));
  symlinkSync('b', join(dir, 'projects', 'a-alias'));
  return { dir, v: { dir, keep: join(dir, 'projects', 'a') } };
}

function plan(name: string, over: Partial<HarnessMountInput> = {}): HarnessMountInput {
  const base = join(R(), name);
  const d = {
    cwd: join(base, 'wt'),
    home: join(base, 'agent', 'home'),
    scratch: join(base, 'agent', 'scratch'),
    tmp: join(base, 'agent', 'tmp'),
  };
  for (const p of Object.values(d)) mkdirSync(p, { recursive: true });
  return {
    ...d,
    readOnlyCwd: false,
    writable: [],
    readonly: [],
    readDirs: [],
    gitDirs: [],
    mayCommit: false,
    realHome: join(base, 'no-home'),
    ...over,
  };
}

const under = (dir: string, p: string) => p === dir || p.startsWith(`${dir}/`);

describe('vaultSiblingMasks / scopedVaultHidden: strict listing', () => {
  it('strict lists the same folders as the default', () => {
    const { v } = vault('strict-same');
    expect(scopedVaultHidden(v, { strict: true })).toEqual(scopedVaultHidden(v));
  });
  it('no projects/ folder: nothing to mask, strict or not', () => {
    const dir = join(R(), 'strict-none', 'vault');
    mkdirSync(join(dir, 'org'), { recursive: true });
    const v = { dir, keep: join(dir, 'projects', 'a') };
    expect(vaultSiblingMasks(v, { strict: true })).toEqual([]);
    expect(vaultSiblingMasks(v)).toEqual([]);
  });
  it('a projects/ that is a link: the default lists its target, strict refuses', () => {
    const dir = join(R(), 'strict-link', 'vault');
    const elsewhere = join(R(), 'strict-link', 'elsewhere');
    mkdirSync(join(elsewhere, 'b'), { recursive: true });
    mkdirSync(dir, { recursive: true });
    symlinkSync(elsewhere, join(dir, 'projects'));
    const v = { dir, keep: join(dir, 'projects', 'a') };
    expect(vaultSiblingMasks(v)).toEqual([join(dir, 'projects', 'b')]);
    expect(() => vaultSiblingMasks(v, { strict: true })).toThrow(/symbolic link/);
  });
  it.skipIf(process.getuid?.() === 0)(
    'an unreadable projects/: the default masks nothing, strict throws',
    () => {
      const { v, dir } = vault('strict-eacces');
      chmodSync(join(dir, 'projects'), 0o000);
      try {
        expect(vaultSiblingMasks(v)).toEqual([]);
        expect(() => vaultSiblingMasks(v, { strict: true })).toThrow();
      } finally {
        chmodSync(join(dir, 'projects'), 0o755);
      }
    },
  );
});

describe('harnessMounts with scopedVaults', () => {
  it('masks the other projects and the .git after the vault bind; the own project, shared folders and links stay', () => {
    const { dir, v } = vault('mounts');
    const mounts = harnessMounts(plan('mounts', { readDirs: [dir], scopedVaults: [v] }));
    const iBind = mounts.findIndex((m) => m.kind === 'ro-bind' && m.dest === dir);
    expect(iBind).toBeGreaterThanOrEqual(0);
    const vaultMasks = mounts.filter(
      (m) => (m.kind === 'tmpfs' || m.kind === 'ro-null') && under(dir, m.dest),
    );
    expect(vaultMasks.map((m) => `${m.kind}:${m.dest}`).sort()).toEqual(
      [`tmpfs:${dir}/.git`, `tmpfs:${dir}/projects/b`, `tmpfs:${dir}/projects/c`].sort(),
    );
    // appended after the bind
    for (const m of vaultMasks) expect(mounts.indexOf(m)).toBeGreaterThan(iBind);
    // the masked set is scopedVaultHidden's list without its links (a-alias) and missing paths
    expect(vaultMasks.map((m) => m.dest).sort()).toEqual(
      scopedVaultHidden(v)
        .filter((p) => !p.endsWith('a-alias'))
        .sort(),
    );
    // nothing at or below a hidden folder survives (the scan mask of projects/b/.env is gone)
    expect(mounts.some((m) => m.dest.startsWith(`${dir}/projects/b/`))).toBe(false);
    // nothing over the own project, the shared folders or the links
    for (const p of ['projects/a', 'org', 'README.md', 'shortcut', 'projects/a-alias'])
      expect(mounts.some((m) => m.dest === join(dir, p))).toBe(false);
  });

  it('a folder bound read-only inside a hidden folder is dropped', () => {
    const { dir, v } = vault('inner-bind');
    const inner = join(dir, 'projects', 'b');
    const mounts = harnessMounts(
      plan('inner-bind', { readonly: [inner], readDirs: [dir], scopedVaults: [v] }),
    );
    expect(mounts.filter((m) => m.dest === inner)).toEqual([{ kind: 'tmpfs', dest: inner }]);
  });

  it('a vault bound through a parent folder is masked too; a vault the plan does not show is skipped', () => {
    const { dir, v } = vault('parent');
    const parent = join(R(), 'parent');
    const viaParent = harnessMounts(plan('parent', { readonly: [parent], scopedVaults: [v] }));
    expect(viaParent).toContainEqual({ kind: 'tmpfs', dest: join(dir, 'projects', 'b') });
    const notShown = harnessMounts(plan('parent2', { scopedVaults: [v] }));
    expect(notShown.some((m) => under(dir, m.dest))).toBe(false);
  });

  it('a hidden entry that is a file is masked with /dev/null', () => {
    const { dir, v } = vault('file');
    writeFileSync(join(dir, 'projects', 'loose.md'), 'LOOSE');
    const mounts = harnessMounts(plan('file', { readDirs: [dir], scopedVaults: [v] }));
    expect(mounts).toContainEqual({ kind: 'ro-null', dest: join(dir, 'projects', 'loose.md') });
  });

  it('fails closed: a list that cannot be made hides the whole clone, with a warning', () => {
    const dir = join(R(), 'closed', 'vault');
    const elsewhere = join(R(), 'closed', 'elsewhere');
    mkdirSync(join(elsewhere, 'b'), { recursive: true });
    mkdirSync(join(dir, 'org'), { recursive: true });
    writeFileSync(join(dir, '.env'), 'X=1');
    symlinkSync(elsewhere, join(dir, 'projects'));
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const mounts = harnessMounts(
        plan('closed', { readDirs: [dir], scopedVaults: [{ dir, keep: join(dir, 'projects', 'a') }] }),
      );
      const inVault = mounts.filter((m) => under(dir, m.dest));
      expect(inVault).toEqual([{ kind: 'tmpfs', dest: dir }]);
      expect(String(warn.mock.calls.at(-1)?.[0])).toMatch(/^WARN sandbox: .*the vault is hidden/);
    } finally {
      warn.mockRestore();
    }
  });

  it('without scopedVaults (absent or empty) the mounts are the same as before', () => {
    const { dir } = vault('same');
    const before = harnessMounts(plan('same', { readDirs: [dir] }));
    expect(harnessMounts(plan('same', { readDirs: [dir], scopedVaults: [] }))).toEqual(before);
    // the vault bound whole, its secret file masked, nothing else in it
    expect(before.filter((m) => under(dir, m.dest))).toEqual([
      { kind: 'ro-bind', src: dir, dest: dir },
      { kind: 'ro-null', dest: join(dir, 'projects', 'b', '.env') },
    ]);
  });

  it('harnessBwrapArgs puts the tmpfs over projects/b after the read-only bind of the vault', () => {
    const { dir, v } = vault('argv');
    const args = harnessBwrapArgs({
      ...(plan('argv', { readDirs: [dir], scopedVaults: [v] }) as HarnessSandboxInput),
      proxySocket: join(R(), 'argv', 'p.sock'),
      bridgePort: 3128,
      hiddenFromShell: [],
    });
    const at = (a: string, b: string) => args.findIndex((x, k) => x === a && args[k + 1] === b);
    const bind = at('--ro-bind', dir);
    expect(bind).toBeGreaterThanOrEqual(0);
    for (const p of ['projects/b', 'projects/c', '.git'])
      expect(at('--tmpfs', join(dir, p))).toBeGreaterThan(bind);
    expect(at('--tmpfs', join(dir, 'projects', 'a'))).toBe(-1);
  });
});

const have = (bin: string) => spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0;
const bwrapOk =
  process.platform === 'linux' &&
  have('bwrap') &&
  spawnSync('socat', ['-V']).status === 0 &&
  spawnSync('bwrap', [
    '--unshare-user',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--',
    '/usr/bin/true',
  ]).status === 0;

describe.skipIf(!bwrapOk)(
  'in the real harness box (bubblewrap): a card shift reads its vault part only',
  () => {
    /**
     * The launch the opencode, Gemini and Codex adapters make (`launchInHarnessSandbox`). The CLI is `/bin/sh -c <script>`: what
     * it reads directly is what the CLI's own file tool sees; the commands it starts through the shell shim are what the model's
     * shell sees. `replaceShell`: Codex (the shim is the box's bash); otherwise opencode and Gemini (the shim first in PATH).
     */
    async function inBox(
      name: string,
      replaceShell: boolean,
      scoped: boolean,
      script: string,
    ): Promise<string> {
      const { dir, v } = vault(name);
      const base = join(R(), name);
      const cwd = join(base, 'wt');
      const dirs = {
        home: join(base, 'agent', 'home'),
        scratch: join(base, 'agent', 'scratch'),
        tmp: join(base, 'agent', 'tmp'),
      };
      for (const d of [cwd, ...Object.values(dirs)]) mkdirSync(d, { recursive: true });
      const launched = await launchInHarnessSandbox({
        cliHosts: [],
        sandbox: {
          cwd,
          readOnlyCwd: false,
          ...dirs,
          writable: [],
          readonly: [],
          readDirs: [dir],
          ...(scoped ? { scopedVaults: [v] } : {}),
          gitDirs: [],
          mayCommit: false,
        },
        // a variable the shell must not see, as the adapters set: the shim is there in both modes
        unsetForShell: ['CLI_ONLY_SECRET'],
        ...(replaceShell ? { replaceShell: true } : {}),
        cmd: {
          bin: '/bin/sh',
          args: ['-c', script.replaceAll('@V@', dir)],
          env: { PATH: '/usr/bin:/bin', HOME: dirs.home, CLI_ONLY_SECRET: 'x', ...proxyEnv(3128) },
        },
      });
      try {
        const r = await execa(launched.command.bin, launched.command.args, {
          cwd,
          env: launched.command.env,
          extendEnv: false,
          reject: false,
          all: true,
          timeout: 30_000,
        });
        return String(r.all ?? '');
      } finally {
        await launched.cleanup();
      }
    }

    /** Reads of everything hidden: other projects (directly and through links) and the vault's `.git`. */
    const hiddenReads = [
      'cat @V@/projects/b/notes.md',
      'ls -A @V@/projects/b',
      'find @V@/projects/b @V@/projects/c',
      'cat @V@/shortcut/notes.md',
      'cat @V@/projects/a-alias/notes.md',
      'grep -r PROJECT- @V@/projects',
      'cat @V@/.git/HEAD',
      'ls -A @V@/.git',
    ].join('; ');
    const ownReads = 'cat @V@/projects/a/PROJECT.md; cat @V@/org/x.md; cat @V@/README.md; ls @V@/projects/a';

    // the shell the CLI starts: `$SHELL -c` (the PATH shim) or `/bin/bash -c` (the shim bound over the box's bash)
    const viaShell = (replaceShell: boolean, cmd: string) =>
      `${replaceShell ? '/bin/bash' : '"$SHELL"'} -c '${cmd}; echo SHELL-CLI_ONLY_SECRET=[$CLI_ONLY_SECRET]'`;

    for (const s of [
      { name: 'opencode / Gemini CLI (PATH shim)', replaceShell: false },
      { name: 'Codex (shim over the box bash)', replaceShell: true },
    ]) {
      it(`${s.name}: neither the CLI nor its shell reads projects/b, projects/c or the vault .git`, async () => {
        const key = s.replaceShell ? 'rs' : 'ps';
        const out = await inBox(
          `box-hidden-${key}`,
          s.replaceShell,
          true,
          `echo CLI:; ${hiddenReads}; echo SHELL:; ${viaShell(s.replaceShell, hiddenReads)}`,
        );
        // the shim really ran (the CLI-only variable is gone in the shell)
        expect(out).toContain('SHELL-CLI_ONLY_SECRET=[]');
        expect(out).not.toContain(B_MARKER);
        expect(out).not.toContain('PROJECT-C');
        expect(out).not.toContain(GIT_MARKER);
        // no listing shows a name inside the hidden folders (`find` prints only the empty folders themselves)
        expect(out).not.toContain('c.md');
        expect(out).not.toMatch(/^\.env$/m);
        expect(out).not.toMatch(/^HEAD$/m);
        expect(out).not.toMatch(/^notes\.md$/m);
      });

      it(`${s.name}: the CLI and its shell read the own project and the shared folders`, async () => {
        const key = s.replaceShell ? 'rs' : 'ps';
        const out = await inBox(
          `box-own-${key}`,
          s.replaceShell,
          true,
          `echo CLI:; ${ownReads}; echo SHELL:; ${viaShell(s.replaceShell, ownReads)}`,
        );
        expect(out).toContain('SHELL-CLI_ONLY_SECRET=[]');
        for (const m of ['OWN-PROJECT-A', 'SHARED-ORG', 'SHARED-README'])
          expect(out.split(m).length - 1, m).toBe(2);
      });
    }

    it('without scopedVaults the same box reads projects/b and the .git (the fixture is readable)', async () => {
      const out = await inBox(
        'box-unscoped',
        false,
        false,
        `cat @V@/projects/b/notes.md; ${viaShell(false, 'cat @V@/shortcut/notes.md; cat @V@/.git/HEAD')}`,
      );
      expect(out.split(B_MARKER).length - 1).toBe(2);
      expect(out).toContain(GIT_MARKER);
    });
  },
);
