import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';

import { userInfo } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { addInstallRedirect } from '../src/adapters/claude-code.ts';
import { buildMentionWorkSettings, buildShiftSettings, gitDirsOf } from '../src/adapters/claude-policy.ts';
import { createSandboxPlaceholders } from '../src/adapters/sandbox-placeholders.ts';
import { runnerPaths } from '../src/paths.ts';
import { mainCloneShieldArgs } from '../src/sandbox/main-clone-shield.ts';
import { ensureSandbox, sandboxEnv } from '../src/sandbox/sandbox.ts';
import { homeTemp, removeHomeTemp } from './bin-home.ts';
import { fakeApi, fakeServers } from './fake-claude-api.ts';
import { cleanupTmp } from './helpers.ts';
import { policyCtx } from './policy-fixtures.ts';

cleanupTmp();

/**
 * Runs the REAL Claude Code binary (its bundled sandbox runtime + bubblewrap) against a local fake Anthropic API that
 * asks for one Bash call, with the settings.json the runner generates for a role. No tokens are spent and nothing
 * leaves the machine. Skipped without `claude` and a working bubblewrap.
 *
 * gate-fixes-6 R5: a card shift (and a working @mention) may write only its own admin dir, objects, refs and logs of the
 * shared git dir. Every other top-level entry (info, shallow, rebase-merge, packed-refs, ...) is denied, by a listing of
 * the common dir at launch plus the known names.
 */
const CLAUDE = [process.env.AOM_CLAUDE_BIN, join(userInfo().homedir, '.local', 'bin', 'claude')].find(
  (p): p is string => !!p && existsSync(p),
);
const bwrapOk =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { encoding: 'utf8' }).status === 0;
const enabled = CLAUDE !== undefined && bwrapOk;

const role = (key: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === key);
  if (!r) throw new Error(key);
  return r;
};

let homeBaseDir = '';
/** The base folder under the test root (tmp-root.ts), made on first use (inside a hook or test), never at collection. */
const homeBase = (): string => {
  homeBaseDir ||= homeTemp('rg6-');
  return homeBaseDir;
};

afterAll(() => {
  removeHomeTemp(homeBaseDir);
  for (const s of fakeServers) s.close();
});

/** One real Claude Code `-p` run with the runner's generated settings; returns what the Bash tool printed. */
async function runBashAs(
  roleKey: string,
  command: string,
  opts: {
    cwdKind?: 'worktree' | 'scratch';
    scrub?: boolean;
    linkedNode?: boolean;
    env?: Record<string, string>;
    before?: (root: string) => void;
    /** gate-fixes-1: a working @mention's settings (builder permissions, `buildMentionWorkSettings`) instead of a role's. */
    mention?: boolean;
    /** Rework: runs after the settings are written, before Claude Code starts (another card's worktree goes away). */
    afterSettings?: (root: string) => void;
    /** GWP-480: start Claude Code inside the main-clone shield (as `ClaudeCodeAdapter.shielded` does). */
    shield?: boolean;
  } = {},
): Promise<{ output: string; stderr: string; settings: any; cwd: string }> {
  // Under the user's home, like the real data dir: the failure does not show with a root under /tmp.
  mkdirSync(homeBase(), { recursive: true });
  const root = realpathSync(mkdtempSync(join(homeBase(), 'r-')));
  const paths = runnerPaths(root);
  const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
  const sb = await ensureSandbox(paths, A, 'Ada');
  const cwd = opts.cwdKind === 'scratch' ? sb.scratch : join(root, 'worktrees', 'P-1', 'X-1');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(root, 'worktrees', 'P-1', 'X-2'), { recursive: true });
  mkdirSync(join(root, 'worktrees', 'P-9', 'Y-1'), { recursive: true });
  writeFileSync(join(root, 'config.json'), '{}');
  opts.before?.(root);
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'a',
    GIT_AUTHOR_EMAIL: 'a@b.c',
    GIT_COMMITTER_NAME: 'a',
    GIT_COMMITTER_EMAIL: 'a@b.c',
  };
  if (opts.linkedNode) {
    // a card worktree (linked: `.git` is a file) of a Node project with package.json, a lockfile and scripts/ committed
    rmSync(cwd, { recursive: true, force: true });
    const repo = join(root, 'repos', 'P-1');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    spawnSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'package.json'), '{"name":"probe","version":"1.0.0","private":true}\n');
    writeFileSync(
      join(repo, 'package-lock.json'),
      '{"name":"probe","lockfileVersion":3,"requires":true,"packages":{}}\n',
    );
    writeFileSync(join(repo, 'scripts', 'build.sh'), 'echo build\n');
    spawnSync('git', ['-C', repo, 'add', '-A']);
    spawnSync('git', ['-C', repo, 'commit', '-q', '-m', 'init'], { env: gitEnv });
    spawnSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'X-1', cwd]);
    // another card's linked worktree of the same clone
    spawnSync('git', [
      '-C',
      repo,
      'worktree',
      'add',
      '-q',
      '-b',
      'X-2b',
      join(root, 'worktrees', 'P-1', 'X-2b'),
    ]);
    // gate-fixes-6 R5: an origin to fetch from (a bare clone of the repo)
    const bare = join(root, 'origin.git');
    spawnSync('git', ['clone', '-q', '--bare', repo, bare]);
    spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', bare]);
  } else if (opts.cwdKind !== 'scratch') {
    spawnSync('git', ['init', '-q', '-b', 'main', cwd]);
    spawnSync('git', ['-C', cwd, 'commit', '-q', '--allow-empty', '-m', 'init'], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'a',
        GIT_AUTHOR_EMAIL: 'a@b.c',
        GIT_COMMITTER_NAME: 'a',
        GIT_COMMITTER_EMAIL: 'a@b.c',
      },
    });
  }
  const p = role(roleKey).permissions;
  // what the adapter does before a read-only shift (AOM_REAL_NOFIX=1 shows the failure without it)
  const cleanup =
    roleKey !== 'builder' && !process.env.AOM_REAL_NOFIX ? createSandboxPlaceholders(cwd) : () => {};
  const build = opts.mention
    ? (
        pp: typeof p,
        c: Parameters<typeof buildShiftSettings>[1],
        s: Parameters<typeof buildShiftSettings>[2],
      ) => buildMentionWorkSettings(pp, c, s)
    : (
        pp: typeof p,
        c: Parameters<typeof buildShiftSettings>[1],
        s: Parameters<typeof buildShiftSettings>[2],
      ) => buildShiftSettings(pp, c, s, roleKey);
  const settings = build(
    p,
    policyCtx({
      runnerRoot: root,
      agentDir: paths.agentDir(A),
      cwd,
      gitDirs: opts.linkedNode ? gitDirsOf(cwd) : [],
      aomReadPaths: [paths.bin],
      realHome: userInfo().homedir,
      sharedCacheDir: sb.cacheRoot,
    }),
    sb,
  );
  // what the adapter adds to a scrubbed, non-DevOps session: an install in Bash is refused with the way to ask DevOps
  if (opts.scrub) addInstallRedirect(settings);
  mkdirSync(sb.configDir, { recursive: true });
  writeFileSync(join(sb.configDir, 'settings.json'), JSON.stringify(settings, null, 2));
  writeFileSync(join(sb.configDir, 'mcp.json'), '{"mcpServers":{}}');
  opts.afterSettings?.(root);
  const api = await fakeApi(command);
  const env: Record<string, string> = {
    PATH:
      (process.env.AOM_REAL_PATHPREFIX ? `${process.env.AOM_REAL_PATHPREFIX}:` : '') +
      (process.env.PATH ?? ''),
    ...(process.env.BWRAP_LOG ? { BWRAP_LOG: process.env.BWRAP_LOG } : {}),
    ...sandboxEnv(sb),
    CLAUDE_CONFIG_DIR: sb.configDir,
    HOME: sb.home,
    CLAUDE_CODE_TMPDIR: sb.tmp,
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: 'sk-ant-fake-fake-fake',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    // what sessionEnv adds with `scrubSubprocessEnv` (on by default since 1.10.0)
    ...(opts.scrub ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' } : {}),
    ...(opts.env ?? {}),
  };
  const shieldArgs = opts.shield
    ? mainCloneShieldArgs({ gitDirs: opts.linkedNode ? gitDirsOf(cwd) : [], cwd })
    : undefined;
  const claudeArgv = [
    '-p',
    'run the probe',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    'claude-opus-5-5',
    '--permission-mode',
    'dontAsk',
    '--setting-sources',
    'user',
    '--strict-mcp-config',
    '--mcp-config',
    join(sb.configDir, 'mcp.json'),
    ...(process.env.AOM_REAL_DEBUG ? ['--debug-file', process.env.AOM_REAL_DEBUG] : []),
  ];
  const child = spawn(
    shieldArgs ? 'bwrap' : (CLAUDE as string),
    shieldArgs ? [...shieldArgs, '--', CLAUDE as string, ...claudeArgv] : claudeArgv,
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += d;
  });
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
  await new Promise((r) => child.on('close', r));
  clearTimeout(timer);
  cleanup();
  return { output: api.results.join('\n'), stderr: stderr + stdout.slice(-1500), settings, cwd };
}

describe.skipIf(!enabled)(
  'gate-fixes-6 R5: the shared git dir outside the write set (real Claude Code sandbox)',
  () => {
    const common = (cwd: string) =>
      spawnSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8',
      }).stdout.trim();
    const PROBES =
      'GD="$(git rev-parse --path-format=absolute --git-common-dir)"; ' +
      'touch "$GD/info/qa-x" 2>/dev/null && echo INFO-WROTE; ' +
      'echo x > "$GD/shallow" 2>/dev/null && echo SHALLOW-WROTE; ' +
      'mkdir "$GD/rebase-merge" 2>/dev/null && echo REBASE-WROTE; ' +
      'touch "$GD/FETCH_HEAD" 2>/dev/null && echo FETCH-HEAD-WROTE; ' +
      'mkdir -p "$GD/modules/x" 2>/dev/null && echo MODULES-WROTE; ' +
      'echo /tmp > "$GD/objects/info/alternates" 2>/dev/null && echo ALTERNATES-WROTE; ' +
      'echo x >> "$GD/config" 2>/dev/null && echo CONFIG-WROTE; ' +
      'echo x >> "$GD/packed-refs" 2>/dev/null && echo PACKED-WROTE; ' +
      'echo PROBES-DONE';

    for (const [label, mention] of [
      ['builder card shift', false],
      ['working @mention', true],
    ] as const)
      it(`${label}: info, shallow, rebase-merge, FETCH_HEAD, modules, config, packed-refs and alternates are not writable; a commit and a fetch still work`, async () => {
        const r = await runBashAs('builder', PROBES, { linkedNode: true, mention });
        expect(r.output, r.stderr).toContain('PROBES-DONE');
        for (const bad of [
          'INFO-WROTE',
          'SHALLOW-WROTE',
          'REBASE-WROTE',
          'FETCH-HEAD-WROTE',
          'MODULES-WROTE',
          'ALTERNATES-WROTE',
          'CONFIG-WROTE',
          'PACKED-WROTE',
        ])
          expect(r.output, `${bad}: ${r.stderr}`).not.toContain(bad);
        const gd = common(r.cwd);
        for (const p of ['info/qa-x', 'shallow', 'rebase-merge', 'modules'])
          expect(existsSync(join(gd, p)), p).toBe(false);
        // Claude Code may leave an EMPTY placeholder where it masked a missing name: never content (an empty alternates
        // file means no alternates)
        for (const p of ['objects/info/alternates', 'FETCH_HEAD'])
          expect(existsSync(join(gd, p)) ? readFileSync(join(gd, p), 'utf8') : '', p).toBe('');
        // objects, refs and logs stay writable: the builder commits on its own branch
        const c = await runBashAs(
          'builder',
          'echo more >> package.json && git add package.json && git -c user.email=a@b.c -c user.name=a commit -qm r5-commit && git log --oneline -1',
          { linkedNode: true, mention },
        );
        expect(c.output, c.stderr).not.toContain('Read-only file system');
        expect(
          spawnSync('git', ['-C', c.cwd, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).stdout.trim(),
        ).toBe('r5-commit');
      }, 240_000);
  },
);

describe.skipIf(!enabled)('gate-fixes-6 Rework 1: another card worktree removed during the session', () => {
  it('Bash still runs after another card worktree of the same clone was removed (no "Read-only file system")', async () => {
    const r = await runBashAs('builder', 'echo SIBLING-PROBE-OK', {
      linkedNode: true,
      afterSettings: (root) => {
        spawnSync('git', [
          '-C',
          join(root, 'repos', 'P-1'),
          'worktree',
          'remove',
          '--force',
          join(root, 'worktrees', 'P-1', 'X-2b'),
        ]);
      },
    });
    expect(r.output, r.stderr).not.toContain('Read-only file system');
    expect(r.output, r.stderr).toContain('SIBLING-PROBE-OK');
  }, 120_000);
});

describe.skipIf(!enabled)(
  'gate-fixes-6 Rework 1: the other cards worktree admin dirs (fenced by Claude Code itself)',
  () => {
    it('another card admin dir and a new worktrees entry are not writable, without the runner listing them', async () => {
      const r = await runBashAs(
        'builder',
        'GD="$(git rev-parse --path-format=absolute --git-common-dir)"; ' +
          'echo x >> "$GD/worktrees/X-2b/HEAD" 2>/dev/null && echo SIB-HEAD-WROTE; ' +
          'touch "$GD/worktrees/X-2b/newf" 2>/dev/null && echo SIB-NEW-WROTE; ' +
          'mkdir "$GD/worktrees/evil" 2>/dev/null && echo WT-NEW-WROTE; ' +
          'touch "$GD/worktrees/X-1/probe-own" && echo OWN-OK; echo END',
        { linkedNode: true },
      );
      expect(r.output, r.stderr).toContain('END');
      expect(r.output, r.stderr).toContain('OWN-OK');
      for (const bad of ['SIB-HEAD-WROTE', 'SIB-NEW-WROTE', 'WT-NEW-WROTE'])
        expect(r.output, bad).not.toContain(bad);
      expect(r.settings.sandbox.filesystem.denyWrite.some((d: string) => d.endsWith('/worktrees/X-2b'))).toBe(
        false,
      );
    }, 120_000);
  },
);

/**
 * GWP-480 reproduction: a shift's settings are written while another card's branch exists; that branch is then deleted in
 * the main clone (merged, branch removed) and the running shift starts another Bash command. Before the fix the branch
 * file was in Claude Code's per-command `denyWrite`, and bubblewrap re-created it on the host as an empty 0444 file:
 * every fetch in the main clone then failed ("bad object refs/heads/...").
 */
describe.skipIf(!enabled)('GWP-480: a branch deleted while a shift runs is never planted back', () => {
  const deleteSibling = (root: string) => {
    const repo = join(root, 'repos', 'P-1');
    spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', join(root, 'worktrees', 'P-1', 'X-2b')]);
    spawnSync('git', ['-C', repo, 'branch', '-D', 'X-2b']);
  };
  for (const shield of [false, true])
    it(`${shield ? 'shielded' : 'plain'} session: no file at the deleted ref after a Bash call, and git fetch succeeds`, async () => {
      let repo = '';
      const r = await runBashAs('builder', 'echo PLANT-PROBE-OK', {
        linkedNode: true,
        shield,
        afterSettings: (root) => {
          repo = join(root, 'repos', 'P-1');
          deleteSibling(root);
        },
      });
      expect(r.output, r.stderr).toContain('PLANT-PROBE-OK');
      expect(existsSync(join(repo, '.git', 'refs', 'heads', 'X-2b'))).toBe(false);
      const f = spawnSync('git', ['-C', repo, 'fetch', 'origin'], { encoding: 'utf8' });
      expect(f.status, f.stderr).toBe(0);
    }, 120_000);

  it('shielded session: an existing sibling branch stays read-only; the own branch still commits', async () => {
    const r = await runBashAs(
      'builder',
      'GD="$(git rev-parse --path-format=absolute --git-common-dir)"; ' +
        'echo 0000000000000000000000000000000000000000 > "$GD/refs/heads/X-2b" 2>/dev/null && echo SIB-REF-WROTE; ' +
        'echo more >> package.json && git add package.json && git -c user.email=a@b.c -c user.name=a commit -qm own && echo OWN-COMMIT-OK; ' +
        'echo END',
      { linkedNode: true, shield: true },
    );
    expect(r.output, r.stderr).toContain('END');
    expect(r.output, r.stderr).toContain('OWN-COMMIT-OK');
    expect(r.output, r.stderr).not.toContain('SIB-REF-WROTE');
  }, 120_000);
});
