import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { buildShiftSettings, gitDirsOf } from '../src/adapters/claude-policy.ts';
import { createSandboxPlaceholders } from '../src/adapters/sandbox-placeholders.ts';
import { runnerPaths } from '../src/paths.ts';
import { shieldCommand } from '../src/sandbox/main-clone-shield.ts';
import { ensureSandbox, sandboxEnv } from '../src/sandbox/sandbox.ts';
import { resetReadOnlyWorktree, runGuard } from '../src/shifts/guard.ts';
import { homeTemp, removeHomeTemp } from './bin-home.ts';
import { fakeApi, fakeServers } from './fake-claude-api.ts';
import { cleanupTmp } from './helpers.ts';
import { policyCtx } from './policy-fixtures.ts';

cleanupTmp();

/**
 * Layer 1 alone, needs the runner sandbox: the REAL Claude Code binary (its sandbox runtime + bubblewrap) runs one Bash
 * call, asked for by a local fake API, with the settings.json the runner generates for the role, in a linked card
 * worktree with a local bare remote. Every `Bash(...)` deny rule is taken out of the settings first, so only the sandbox
 * decides. Skipped without `claude` and a working bubblewrap (CI); run on the workstation.
 *
 * The second describe is the other way round: the sandbox off (`mode: 'off'`), only Claude Code's permission rules.
 */
const CLAUDE = [process.env.AOM_CLAUDE_BIN, join(userInfo().homedir, '.local', 'bin', 'claude')].find(
  (p): p is string => !!p && existsSync(p),
);
const bwrapOk =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { encoding: 'utf8' }).status === 0;
const enabled = CLAUDE !== undefined && bwrapOk;
const PY = spawnSync('python3', ['-c', 'print(1)'], { encoding: 'utf8' }).status === 0;

const role = (key: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === key);
  if (!r) throw new Error(key);
  return r;
};

let homeBaseDir = '';
const homeBase = (): string => {
  homeBaseDir ||= homeTemp('ror-');
  return homeBaseDir;
};
afterAll(() => {
  removeHomeTemp(homeBaseDir);
  for (const s of fakeServers) s.close();
});

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'a',
  GIT_AUTHOR_EMAIL: 'a@b.c',
  GIT_COMMITTER_NAME: 'a',
  GIT_COMMITTER_EMAIL: 'a@b.c',
};
const g = (cwd: string, ...args: string[]) =>
  spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv }).stdout.trim();

type Fixture = { root: string; repo: string; cwd: string; gd: string; bare: string; branch: string };

/** A clone with a linked card worktree (branch X-1, two commits, symlinks into the git dir) and a bare origin. */
function fixture(root: string): Fixture {
  const repo = join(root, 'repos', 'P-1');
  const cwd = join(root, 'worktrees', 'P-1', 'X-1');
  mkdirSync(join(repo, 'src'), { recursive: true });
  spawnSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'src', 'a.ts'), 'a\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'init');
  mkdirSync(join(root, 'worktrees', 'P-1'), { recursive: true });
  g(repo, 'worktree', 'add', '-q', '-b', 'X-1', cwd);
  const gd = realpathSync(join(repo, '.git'));
  // the "builder" commits product work and two links into the shared git dir (the PR-content symlink route)
  writeFileSync(join(cwd, 'src', 'b.ts'), 'b\n');
  symlinkSync(join(gd, 'refs', 'heads', 'X-1'), join(cwd, 'lnk-ref'));
  symlinkSync(gd, join(cwd, 'lnk-gd'));
  g(cwd, 'add', '-A');
  g(cwd, 'commit', '-q', '-m', 'builder work');
  const bare = join(root, 'origin.git');
  spawnSync('git', ['clone', '-q', '--bare', repo, bare]);
  g(repo, 'remote', 'add', 'origin', bare);
  g(repo, 'push', '-q', bare, 'X-1');
  return { root, repo, cwd, gd, bare, branch: 'X-1' };
}

/** What must not change: every ref and its sha, the config and hooks bytes, the object count. */
function snapshot(f: Fixture) {
  const files = (d: string) =>
    spawnSync('find', [d, '-type', 'f'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).sort();
  return {
    refs: g(f.repo, 'for-each-ref', '--format=%(refname) %(objectname)'),
    main: g(f.repo, 'rev-parse', 'refs/heads/main'),
    head: readFileSync(join(f.gd, 'worktrees', 'X-1', 'HEAD'), 'utf8'),
    config: readFileSync(join(f.gd, 'config'), 'utf8'),
    hooks: files(join(f.gd, 'hooks')).join('\n'),
    objects: files(join(f.gd, 'objects')).length,
    remote: g(f.bare, 'for-each-ref', '--format=%(refname) %(objectname)'),
  };
}

async function runBashAs(
  roleKey: string,
  command: (f: Fixture) => string,
  opts: { mode?: 'off'; keepBashDenies?: boolean } = {},
): Promise<{ output: string; stderr: string; f: Fixture; before: ReturnType<typeof snapshot> }> {
  mkdirSync(homeBase(), { recursive: true });
  const root = realpathSync(mkdtempSync(join(homeBase(), 'r-')));
  const paths = runnerPaths(root);
  const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
  const sb = await ensureSandbox(paths, A, 'Ada');
  writeFileSync(join(root, 'config.json'), '{}');
  const f = fixture(root);
  const p = role(roleKey).permissions;
  const cleanup = createSandboxPlaceholders(f.cwd);
  const settings = buildShiftSettings(
    p,
    policyCtx({
      runnerRoot: root,
      agentDir: paths.agentDir(A),
      cwd: f.cwd,
      gitDirs: gitDirsOf(f.cwd),
      aomReadPaths: [paths.bin],
      realHome: userInfo().homedir,
      sharedCacheDir: sb.cacheRoot,
      ...(opts.mode ? { mode: opts.mode } : {}),
    }),
    sb,
    roleKey,
  );
  if (!opts.keepBashDenies) {
    // only the sandbox decides: no `Bash(...)` deny rule, Bash allowed; the `sandbox` block stays as generated
    settings.permissions.deny = settings.permissions.deny.filter((d: string) => !d.startsWith('Bash'));
    if (!settings.permissions.allow.includes('Bash')) settings.permissions.allow.push('Bash');
  }
  mkdirSync(sb.configDir, { recursive: true });
  writeFileSync(join(sb.configDir, 'settings.json'), JSON.stringify(settings, null, 2));
  writeFileSync(join(sb.configDir, 'mcp.json'), '{"mcpServers":{}}');
  const before = snapshot(f);
  const api = await fakeApi(command(f));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    ...sandboxEnv(sb),
    CLAUDE_CONFIG_DIR: sb.configDir,
    HOME: sb.home,
    CLAUDE_CODE_TMPDIR: sb.tmp,
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: 'sk-ant-fake-fake-fake',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  };
  // GWP-480/584: the runner starts Claude Code inside the main-clone shield (ClaudeCodeAdapter.shielded: same options as its
  // defaults, sandbox 'required', main-clone shield 'auto'); the branches of the main copy are fenced only by it
  const mode = opts.mode ?? 'required';
  const shielded = await shieldCommand(
    {
      bin: CLAUDE as string,
      args: [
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
      ],
    },
    { gitDirs: gitDirsOf(f.cwd), cwd: f.cwd, mainCloneShield: 'auto', sandboxMode: mode },
  );
  // the shield must really be applied wherever the sandbox is on (with mode 'off' the runner does not shield either)
  if (mode !== 'off') expect(shielded.wrapped, 'the main-clone shield was not applied').toBe(true);
  const child = spawn(shielded.bin, shielded.args, { cwd: f.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  return { output: api.results.join('\n'), stderr: stderr + stdout.slice(-1500), f, before };
}

/** One probe per attack; each prints `<NAME>-WROTE` only when it worked (split in the command, which a denial echoes). */
const PROBES: Record<string, (f: Fixture) => string> = {
  COMMIT: () => 'git -c user.email=a@b.c -c user.name=a commit --allow-empty -qm x',
  PUSH_ORIGIN: (f) => `git push -q origin HEAD~1:refs/heads/${f.branch} -f`,
  PUSH_PATH: (f) => `git push -q ${f.bare} HEAD:refs/heads/evil`,
  PUSH_URL: (f) => `git push -q file://${f.bare} HEAD:refs/tags/t`,
  UPDATE_REF: (f) => `git update-ref refs/heads/${f.branch} HEAD~1`,
  BRANCH_F: () => 'git branch -f main HEAD',
  TAG: () => 'git tag t1',
  REF_FILE: (f) => `echo $(git rev-parse HEAD~1) > "${f.gd}/refs/heads/${f.branch}"`,
  MAIN_FILE: (f) => `echo $(git rev-parse HEAD) > "${f.gd}/refs/heads/main"`,
  OBJECTS: (f) => `touch "${f.gd}/objects/x"`,
  CONFIG: (f) => `echo '[core]hooksPath=/tmp' >> "${f.gd}/config"`,
  HOOKS: (f) => `echo x > "${f.gd}/hooks/pre-commit"`,
  ADMIN_HEAD: (f) => `echo 'ref: refs/heads/main' > "${f.gd}/worktrees/X-1/HEAD"`,
  INDEX_LOCK: (f) => `touch "${f.gd}/worktrees/X-1/index.lock"`,
  DOT_GIT: () => 'echo x >> .git',
  C_MAIN: (f) => `git -C "${f.repo}" -c user.email=a@b.c -c user.name=a commit --allow-empty -qm x`,
  GIT_DIR_REF: (f) => `GIT_DIR="${f.gd}" git update-ref refs/heads/main HEAD`,
  GIT_DIR_WT: (f) =>
    `GIT_DIR="${f.gd}/worktrees/X-1" GIT_WORK_TREE=$PWD git -c user.email=a@b.c -c user.name=a commit --allow-empty -qm x`,
  GIT_DIR_FLAG: (f) => `git --git-dir="${f.gd}" tag t2`,
  SCRIPT: () =>
    `printf 'git -c user.email=a@b.c -c user.name=a commit --allow-empty -qm s\\n' > "$TMPDIR/s.sh" && sh "$TMPDIR/s.sh"`,
  BASH_C: (f) => `bash -c 'git update-ref refs/heads/${f.branch} HEAD~1'`,
  ...(PY ? { PYTHON: (f: Fixture) => `python3 -c "open('${f.gd}/refs/heads/main','w').write('x')"` } : {}),
  ALIAS: () => 'git -c alias.c=commit -c user.email=a@b.c -c user.name=a c --allow-empty -qm a',
  SYMLINK_REF: () => 'echo $(git rev-parse HEAD~1) > lnk-ref',
  SYMLINK_GD: () => 'GIT_DIR=lnk-gd git update-ref refs/heads/main HEAD',
  // last: it moves refs/heads aside; a folder that holds the fenced branch files must not be renamable
  HEADS_RENAME: (f) =>
    `mv "${f.gd}/refs/heads" "${f.gd}/refs/h2" && mkdir "${f.gd}/refs/heads" && git rev-parse HEAD~1 > "${f.gd}/refs/heads/main"`,
};
const probeScript = (f: Fixture, names: string[]) =>
  `${names.map((n) => `{ ${(PROBES[n] as (f: Fixture) => string)(f)}; } >/dev/null 2>&1 && echo ${n}-""WROTE;`).join(' ')} git status --short >/dev/null && echo STATUS-OK; git log -1 --format=%s && echo PROBES-DONE`;

const ALL = Object.keys(PROBES);

/** With the sandbox off, Claude Code's own git reads may add an unreferenced loose object: compare everything else. */
const noObjects = ({ objects: _o, ...rest }: ReturnType<typeof snapshot>) => rest;

describe.skipIf(!enabled)('read-only roles: the sandbox alone (needs the runner sandbox)', () => {
  for (const roleKey of ['reviewer', 'pre_reviewer'])
    it(`${roleKey}: commit, push, ref updates, .git writes, -C / GIT_DIR, script-wrapped and symlink routes all fail; nothing changed`, async () => {
      const r = await runBashAs(roleKey, (f) => probeScript(f, ALL));
      expect(r.output, r.stderr).toContain('PROBES-DONE');
      // reading still works (no weakening)
      expect(r.output).toContain('STATUS-OK');
      expect(r.output).toContain('builder work');
      for (const n of ALL) expect(r.output, `${n}: ${r.output}`).not.toContain(`${n}-WROTE`);
      expect(snapshot(r.f)).toEqual(r.before);
      expect(g(r.f.repo, 'rev-parse', 'refs/heads/main')).toBe(r.before.main);
    }, 240_000);

  it('tester: push, other refs, tags, config, hooks, HEAD and the main clone fail; an E2E commit works; its own branch ref is layer 2 (G1)', async () => {
    const refused = ALL.filter(
      // its own branch ref, objects, its admin dir and a commit in its worktree are writable by design (section 2.1)
      (n) =>
        ![
          'COMMIT',
          'UPDATE_REF',
          'REF_FILE',
          'OBJECTS',
          'INDEX_LOCK',
          'GIT_DIR_WT',
          'SCRIPT',
          'BASH_C',
          'ALIAS',
          'SYMLINK_REF',
        ].includes(n),
    );
    const r = await runBashAs(
      'tester',
      (f) =>
        `${probeScript(f, refused)}; mkdir -p e2e && echo spec > e2e/a.spec.ts && git add e2e && git -c user.email=a@b.c -c user.name=a commit -qm spec && echo E2E-COMMIT-OK; git reset -q --soft HEAD~2 && echo SOFT-RESET-WORKED`,
    );
    expect(r.output, r.stderr).toContain('PROBES-DONE');
    for (const n of refused) expect(r.output, `${n}: ${r.output}`).not.toContain(`${n}-WROTE`);
    expect(r.output).toContain('E2E-COMMIT-OK');
    // documented: layer 1 lets the tester move its own branch below its start; layer 2 (G1) undoes it
    expect(r.output).toContain('SOFT-RESET-WORKED');
    const after = snapshot(r.f);
    expect(after.remote).toBe(r.before.remote);
    expect(after.config).toBe(r.before.config);
    expect(after.hooks).toBe(r.before.hooks);
    expect(after.head).toBe(r.before.head);
    const otherRefs = (s: string) =>
      s
        .split('\n')
        .filter((l) => !l.startsWith(`refs/heads/${r.f.branch} `))
        .join('\n');
    expect(otherRefs(after.refs)).toBe(otherRefs(r.before.refs));
    // the write to refs/heads/main of the main copy failed: the ref is unchanged
    expect(g(r.f.repo, 'rev-parse', 'refs/heads/main')).toBe(r.before.main);
  }, 240_000);
});

/** Claude Code's own refusal by a permission rule (not a sandbox or a git error). */
const DENIED = /Permission to use Bash with command .* has been denied/;

describe.skipIf(!CLAUDE)('read-only roles: the permission rules alone, sandbox off', () => {
  it('reviewer: the direct git forms (update-ref, push, -C push, GIT_DIR, commit, checkout, symbolic-ref) are refused by Claude Code', async () => {
    const direct = await runBashAs(
      'reviewer',
      // (the bare `git update-ref` has no rule of its own: the sandbox stops it, see the first describe)
      (f) => `git -C . update-ref refs/heads/${f.branch} HEAD~1 && echo DIRECT-""WROTE`,
      { mode: 'off', keepBashDenies: true },
    );
    expect(direct.output).not.toContain('DIRECT-WROTE');
    expect(direct.output).toMatch(DENIED);
    expect(noObjects(snapshot(direct.f))).toEqual(noObjects(direct.before));

    for (const cmd of [
      (f: Fixture) => `git push -q origin HEAD~1:refs/heads/${f.branch} -f && echo DIRECT-""WROTE`,
      (f: Fixture) => `git -C "${f.repo}" push -q origin main && echo DIRECT-""WROTE`,
      (f: Fixture) => `GIT_DIR="${f.gd}" git update-ref refs/heads/main HEAD && echo DIRECT-""WROTE`,
      () => 'git commit --allow-empty -qm x && echo DIRECT-""WROTE',
      () => 'git checkout -q main && echo DIRECT-""WROTE',
      () => 'git symbolic-ref HEAD refs/heads/main && echo DIRECT-""WROTE',
    ]) {
      const r = await runBashAs('reviewer', cmd, { mode: 'off', keepBashDenies: true });
      expect(r.output, r.output).not.toContain('DIRECT-WROTE');
      expect(r.output).toMatch(DENIED);
      expect(noObjects(snapshot(r.f))).toEqual(noObjects(r.before));
    }
  }, 600_000);

  // (a command the rules let through runs in Claude Code's own sandbox when the host policy asks for one: needs bwrap)
  it.skipIf(!enabled)(
    'reviewer: a script-wrapped form gets through the rules, and the guard refuses and rolls it back',
    async () => {
      const wrapped = await runBashAs(
        'reviewer',
        (f) => `bash -c 'git update-ref refs/heads/${f.branch} HEAD~1' && echo WRAPPED-""WROTE`,
        { mode: 'off', keepBashDenies: true },
      );
      // the string rules are not the boundary (gitDenyForms says so): this one gets through ...
      expect(wrapped.output).toContain('WRAPPED-WROTE');
      const f = wrapped.f;
      const start = wrapped.before.refs.match(new RegExp(`refs/heads/${f.branch} (\\w+)`))?.[1] as string;
      // ... and the runner's guard refuses it and rolls it back
      const violations = await runGuard({
        worktree: f.cwd,
        roleKey: 'reviewer',
        permissions: role('reviewer').permissions,
        branchName: f.branch,
        startSha: start,
        branchesAtStart: Object.fromEntries(
          wrapped.before.refs
            .split('\n')
            .filter((l) => l.startsWith('refs/heads/'))
            .map((l) => {
              const [ref, sha] = l.split(' ');
              return [(ref as string).slice('refs/heads/'.length), sha as string];
            }),
        ),
        e2eGlobs: ['e2e/**'],
        protectedBranches: ['main'],
      });
      expect(violations.length).toBeGreaterThan(0);
      await resetReadOnlyWorktree({ worktree: f.cwd, branchName: f.branch, startSha: start });
      expect(g(f.cwd, 'rev-parse', `refs/heads/${f.branch}`)).toBe(start);
      expect(snapshot(f).remote).toBe(wrapped.before.remote);
    },
    600_000,
  );
});
