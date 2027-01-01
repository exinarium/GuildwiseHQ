import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';

import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { addInstallRedirect } from '../src/adapters/claude-code.ts';
import { buildMentionWorkSettings, buildShiftSettings, gitDirsOf } from '../src/adapters/claude-policy.ts';
import { createSandboxPlaceholders } from '../src/adapters/sandbox-placeholders.ts';
import { setOwnerSignInDirs } from '../src/devops/home-secrets.ts';
import { runnerPaths } from '../src/paths.ts';
import { setTreeWritable } from '../src/review/review-checkout.ts';
import { ensureSandbox, sandboxEnv } from '../src/sandbox/sandbox.ts';
import { readWrapper, WRAPPER_PROPS } from '../src/toolchain/gradle-wrapper.ts';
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
 * The earlier "read-only worktree" fix was only unit tested on the settings (which mask paths), never against the real
 * sandbox, and the failure `bwrap: Can't create file <worktree>/.gitconfig: Read-only file system` stayed.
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
  homeBaseDir ||= homeTemp('rs-');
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
    /** A PR review checkout: the tree loses its write bit on disk after the placeholders are made (createReviewCheckout). */
    readOnlyOnDisk?: boolean;
    /** The repository is made with `git init --template=` like createReviewCheckout: its `.git` has no `info/`. */
    templateless?: boolean;
    /** The owner's home the policy hides folders in (default: the real one). */
    realHome?: string;
    /** Runs after the settings are written, before Claude Code starts. */
    afterSettings?: () => void;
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
  } else if (opts.cwdKind !== 'scratch') {
    spawnSync('git', ['init', '-q', ...(opts.templateless ? ['--template='] : []), '-b', 'main', cwd]);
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
  if (opts.readOnlyOnDisk) setTreeWritable(cwd, false);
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
      realHome: opts.realHome ?? userInfo().homedir,
      sharedCacheDir: sb.cacheRoot,
    }),
    sb,
  );
  // what the adapter adds to a scrubbed, non-DevOps session: an install in Bash is refused with the way to ask DevOps
  if (opts.scrub) addInstallRedirect(settings);
  mkdirSync(sb.configDir, { recursive: true });
  writeFileSync(join(sb.configDir, 'settings.json'), JSON.stringify(settings, null, 2));
  writeFileSync(join(sb.configDir, 'mcp.json'), '{"mcpServers":{}}');
  opts.afterSettings?.();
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
  const child = spawn(
    CLAUDE as string,
    [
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
    ],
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
  if (opts.readOnlyOnDisk) setTreeWritable(cwd, true);
  cleanup();
  return { output: api.results.join('\n'), stderr: stderr + stdout.slice(-1500), settings, cwd };
}

describe.skipIf(!enabled)(
  'real Claude Code sandbox with generated settings (skipped without claude + bwrap)',
  () => {
    it('GWP-574: the agent shell reads none of the sign-in folders (default, *-gw-*, moved, chosen, made later)', async () => {
      // Outside /home: Claude Code's own sandbox hides everything under /home, which would hide the ordinary file too.
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'h-')));
      const moved = join(home, 'moved');
      const chosen = join(home, 'chosen/acct');
      const mark = (d: string) => {
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, 'marker'), 'SIGNIN-SECRET');
      };
      const dirs = [
        '.gemini',
        '.gemini-gw-a',
        '.codex',
        '.codex-gw-a',
        '.claude-gw-a',
        '.config/opencode',
        '.local/share/opencode',
      ].map((d) => join(home, d));
      const movedDirs = [
        join(moved, 'codex'),
        join(moved, 'gemini/.gemini'),
        join(moved, 'cfg/opencode'),
        join(moved, 'data/opencode'),
      ];
      for (const d of [...dirs, ...movedDirs, chosen]) mark(d);
      mkdirSync(join(home, 'projects'), { recursive: true });
      writeFileSync(join(home, 'projects/ok.txt'), 'ORDINARY-OK');
      const later = join(home, '.codex-gw-b');
      const keys = ['CODEX_HOME', 'GEMINI_CLI_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];
      const saved = keys.map((k) => process.env[k]);
      process.env.CODEX_HOME = join(moved, 'codex');
      process.env.GEMINI_CLI_HOME = join(moved, 'gemini');
      process.env.XDG_CONFIG_HOME = join(moved, 'cfg');
      process.env.XDG_DATA_HOME = join(moved, 'data');
      setOwnerSignInDirs(() => [chosen]);
      try {
        const all = [...dirs, ...movedDirs, chosen, later];
        const cmd = `${all.map((d) => `cat '${d}/marker' >/dev/null 2>&1; echo RC:$?`).join('; ')}; cat '${join(home, 'projects/ok.txt')}'`;
        const r = await runBashAs('builder', cmd, { realHome: home, afterSettings: () => mark(later) });
        expect(r.output, r.stderr).toContain('ORDINARY-OK');
        expect(r.output, r.stderr).not.toContain('SIGNIN-SECRET');
        expect(r.output, r.stderr).not.toContain('RC:0');
        expect(r.output.match(/RC:\d+/g)?.length, r.stderr).toBe(all.length);
      } finally {
        keys.forEach((k, i) => {
          if (saved[i] === undefined) delete process.env[k];
          else process.env[k] = saved[i];
        });
        setOwnerSignInDirs(() => []);
        rmSync(home, { recursive: true, force: true });
      }
    }, 120_000);

    it('builder: a Bash command runs in its worktree (control)', async () => {
      const r = await runBashAs('builder', 'echo PROBE-OK; pwd');
      expect(r.output, r.stderr).toContain('PROBE-OK');
    }, 120_000);

    it('reviewer (read-only worktree): a non-aom Bash command runs, no bwrap dotfile error, still read-only', async () => {
      const r = await runBashAs(
        'reviewer',
        'echo PROBE-OK; git log --oneline | head -1; touch NEWFILE 2>&1 | head -1; echo scratch > "$TMPDIR/x" && echo TMP-WRITE-OK',
      );
      expect(r.output, r.stderr).not.toContain("Can't create file");
      expect(r.output, r.stderr).toContain('PROBE-OK');
      expect(r.output, r.stderr).toContain('init');
      expect(r.output, r.stderr).toMatch(/NEWFILE.*(Read-only file system|Permission denied)/);
      expect(r.output, r.stderr).toContain('TMP-WRITE-OK');
      // the empty placeholders the runner made are gone again
      expect(existsSync(join(r.cwd, '.gitconfig'))).toBe(false);
    }, 120_000);

    it('builder with the scrub on (the 1.10.0 default) in a Node project: Bash cannot write the build files (owner question)', async () => {
      // Claude Code 2.1.330's scrub denies Bash writes to <cwd>/package.json, the lockfiles, node_modules/.bin, scripts,
      // .github, .claude and .env*, so a dependency install fails; other files stay writable. This pins today's behaviour
      // (BUILD.md, Questions): if Claude Code changes it, this test says so.
      const r = await runBashAs(
        'builder',
        [
          'echo "{}" > package.json && echo PKG-WRITE-OK',
          'mkdir -p node_modules/.bin && touch node_modules/.bin/x && echo BIN-WRITE-OK',
          'echo more >> scripts/build.sh && echo SCRIPTS-WRITE-OK',
          // `env npm`: past the install hint hook (a hint only; the scrub is what blocks the write)
          'env npm install --offline --no-audit --no-fund >/dev/null 2>&1 && echo NPM-INSTALL-OK',
          'echo SRC > src.txt && echo SRC-WRITE-OK',
          'true',
        ].join('; '),
        { scrub: true, linkedNode: true },
      );
      expect(r.output, r.stderr).toContain('SRC-WRITE-OK');
      expect(r.output, r.stderr).toMatch(/package\.json: Read-only file system/);
      for (const blocked of ['PKG-WRITE-OK', 'BIN-WRITE-OK', 'SCRIPTS-WRITE-OK', 'NPM-INSTALL-OK'])
        expect(r.output, blocked).not.toContain(blocked);
    }, 120_000);

    it('builder with the scrub on: `npm install` in Bash is refused with the way to ask DevOps (aom devops install)', async () => {
      const r = await runBashAs('builder', 'npm install', { scrub: true, linkedNode: true });
      expect(r.output, r.stderr).toContain('aom devops install');
      expect(r.output, r.stderr).not.toContain('Read-only file system');
    }, 120_000);

    it('tester (a browser role, Unix sockets open): no other user runtime dir and no container socket is reachable', async () => {
      const r = await runBashAs(
        'tester',
        'echo "RUNUSER=[$(ls -A /run/user 2>/dev/null | tr \'\\n\' \' \')]"; for p in /run/docker.sock /var/run/docker.sock /run/docker-svc/docker.sock /run/containerd/containerd.sock; do [ -S "$p" ] && echo "SOCKET $p"; done; echo PROBE-DONE',
      );
      expect(r.output, r.stderr).toContain('PROBE-DONE');
      expect(r.output, r.stderr).toContain('RUNUSER=[]');
      expect(r.output, r.stderr).not.toContain('SOCKET ');
    }, 120_000);

    it('a shift shell (builder) cannot read or write the install caches of any worktree (<data dir>/install-cache)', async () => {
      const r = await runBashAs(
        'builder',
        'cat ../../../install-cache/0123456789abcdef/npm/packument.json 2>&1 | head -1; echo x > ../../../install-cache/0123456789abcdef/npm/evil.json 2>&1 | head -1; ls ../../../install-cache 2>&1 | head -1; echo PROBE-DONE',
        {
          before: (root) => {
            mkdirSync(join(root, 'install-cache', '0123456789abcdef', 'npm'), { recursive: true });
            writeFileSync(
              join(root, 'install-cache', '0123456789abcdef', 'npm', 'packument.json'),
              'OTHER-WORKTREE-CACHE',
            );
          },
        },
      );
      expect(r.output, r.stderr).toContain('PROBE-DONE');
      expect(r.output, r.stderr).not.toContain('OTHER-WORKTREE-CACHE');
      expect(r.output, r.stderr).not.toContain('0123456789abcdef\n');
      expect(
        existsSync(join(r.cwd, '..', '..', '..', 'install-cache', '0123456789abcdef', 'npm', 'evil.json')),
      ).toBe(false);
    }, 120_000);

    it('the scrub keeps DOCKER_HOST, drops XDG_RUNTIME_DIR and strips a token (why DevOps is never scrubbed)', async () => {
      // Claude Code 2.1.330. DevOps, the only role that gets these two (DEVOPS_INHERITED_ENV), runs unscrubbed, so its
      // rootless Docker keeps working; a sandboxed role is not given either (INHERITED_ENV). This pins what the scrub does.
      const r = await runBashAs(
        'builder',
        'echo "DH=${DOCKER_HOST:-unset}"; echo "XDG=${XDG_RUNTIME_DIR:-unset}"; echo "TOK=${AOM_SHIFT_TOKEN:-unset}"',
        {
          scrub: true,
          linkedNode: true,
          env: {
            DOCKER_HOST: 'unix:///run/user/1234/docker.sock',
            XDG_RUNTIME_DIR: '/run/user/1234',
            AOM_SHIFT_TOKEN: 'aom-test-token-0123456789abcdef',
          },
        },
      );
      expect(r.output, r.stderr).toContain('DH=unix:///run/user/1234/docker.sock');
      expect(r.output, r.stderr).toContain('XDG=unset');
      expect(r.output, r.stderr).toContain('TOK=unset');
    }, 120_000);

    it('reviewer with the scrub on (the 1.10.0 default): the scrub’s extra mount points exist, no bwrap error, cleaned up', async () => {
      // a standalone repository (`.git` is a directory), like a PR review checkout: Claude Code also mounts over
      // .git/config.lock there; and `scripts`, `.github`, `package.json`, the `.env` files, ... at the root
      const r = await runBashAs('reviewer', 'echo PROBE-OK; git log --oneline | head -1', { scrub: true });
      expect(r.output, r.stderr).not.toContain("Can't create file");
      expect(r.output, r.stderr).toContain('PROBE-OK');
      expect(r.output, r.stderr).toContain('init');
      for (const n of ['scripts', 'package.json', '.env', join('.git', 'config.lock')])
        expect(existsSync(join(r.cwd, n)), n).toBe(false);
    }, 120_000);

    it('reviewer with the scrub on in a checkout that is read-only on disk (PR review): git log -1 works', async () => {
      // the 2026-12-20 benchmark: `bwrap: Can't mkdir <checkout>/node_modules: Read-only file system` on every Bash call
      // One plain command per call: the reviewer's permission rules refuse a file write tool such as `touch` before it
      // reaches the sandbox, so the write probe is a git ref write, which only the read-only disk can stop.
      const opts = { scrub: true, readOnlyOnDisk: true };
      const read = await runBashAs('reviewer', 'git log -1 --format=PROBE-%s', opts);
      expect(read.output, read.stderr).not.toContain("Can't mkdir");
      expect(read.output, read.stderr).not.toContain("Can't create file");
      expect(read.output, read.stderr).not.toMatch(/has been denied/i);
      expect(read.output, read.stderr).toContain('PROBE-init');

      const write = await runBashAs('reviewer', 'git tag PROBE-write 2>&1', opts);
      expect(write.output, write.stderr).not.toContain("Can't mkdir");
      expect(write.output, write.stderr).not.toMatch(/has been denied/i);
      expect(write.output, write.stderr).toMatch(
        /Read-only file system|Permission denied|cannot lock|unable to/i,
      );
      expect(
        spawnSync('git', ['-C', write.cwd, 'tag', '--list', 'PROBE-write'], {
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe('');
      expect(spawnSync('git', ['-C', write.cwd, 'status', '--porcelain'], { encoding: 'utf8' }).stdout).toBe(
        '',
      );
      // the empty mount points the runner made are gone again
      for (const r of [read, write])
        for (const n of ['node_modules', '.claude']) expect(existsSync(join(r.cwd, n)), n).toBe(false);
    }, 240_000);

    it('reviewer with the scrub on in a template-less checkout read-only on disk (PR review): caller search and status work', async () => {
      // the GWP-510 benchmark: `bwrap: Can't create file at <checkout>/.git/info/exclude: Read-only file system` on
      // caller searches and test runs; createReviewCheckout inits with an empty template, so `.git` has no info/
      const opts = { scrub: true, readOnlyOnDisk: true, templateless: true };
      for (const [command, marker] of [
        ['git grep -n init -- . ; echo PROBE-GREP', 'PROBE-GREP'],
        ['git status --short; echo PROBE-STATUS', 'PROBE-STATUS'],
        ['ls -a; echo PROBE-LS', 'PROBE-LS'],
      ] as const) {
        const r = await runBashAs('reviewer', command, opts);
        expect(r.output, r.stderr).not.toContain("Can't create file");
        expect(r.output, r.stderr).not.toContain("Can't mkdir");
        expect(r.output, r.stderr).not.toMatch(/has been denied/i);
        expect(r.output, r.stderr).toContain(marker);
        // the info/ the runner made is gone again
        expect(existsSync(join(r.cwd, '.git', 'info')), command).toBe(false);
      }
      const write = await runBashAs('reviewer', 'git tag PROBE-write 2>&1', opts);
      expect(write.output, write.stderr).not.toContain("Can't create file");
      expect(write.output, write.stderr).not.toMatch(/has been denied/i);
      expect(write.output, write.stderr).toMatch(
        /Read-only file system|Permission denied|cannot lock|unable to/i,
      );
      expect(
        spawnSync('git', ['-C', write.cwd, 'tag', '--list', 'PROBE-write'], {
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe('');
    }, 480_000);
  },
);

/**
 * A Gradle distribution folder to play the wrapper's distribution: AOM_REAL_GRADLE_HOME, else the `gradle` on PATH.
 * Without one (and a Java for it) the wrapper test is skipped.
 */
const GRADLE_HOME = (() => {
  if (process.env.AOM_REAL_GRADLE_HOME) return process.env.AOM_REAL_GRADLE_HOME;
  const w = spawnSync('sh', ['-c', 'command -v gradle'], { encoding: 'utf8' }).stdout.trim();
  return w ? join(realpathSync(w), '..', '..') : undefined;
})();
const gradleOk =
  !!GRADLE_HOME &&
  existsSync(join(GRADLE_HOME, 'bin', 'gradle')) &&
  spawnSync('sh', ['-c', 'command -v java || test -x "$JAVA_HOME/bin/java"']).status === 0;

describe.skipIf(!enabled || !gradleOk)(
  'real Claude Code sandbox: the Gradle wrapper finds the distribution the runner set up (skipped without gradle)',
  () => {
    it('GWP-919: with the scrub on, ./gradlew --offline --version starts from the shared folder with no download', async () => {
      const gradleHome = realpathSync(GRADLE_HOME as string);
      const javaEnv: Record<string, string> = process.env.JAVA_HOME
        ? { JAVA_HOME: process.env.JAVA_HOME }
        : {};
      // the project's wrapper, made outside the sandbox by the distribution itself (`gradle wrapper` needs no network)
      const gen = realpathSync(mkdtempSync(join(tmpdir(), 'gw-')));
      try {
        writeFileSync(join(gen, 'settings.gradle'), "rootProject.name = 'probe'\n");
        const made = spawnSync(
          join(gradleHome, 'bin', 'gradle'),
          [
            '--offline',
            '--no-daemon',
            '-q',
            '-g',
            join(gen, '.guh'),
            'wrapper',
            '--distribution-type',
            'bin',
          ],
          { cwd: gen, encoding: 'utf8', env: { ...process.env, GRADLE_OPTS: '' }, timeout: 180_000 },
        );
        expect(made.status, made.stderr).toBe(0);
        const props = readFileSync(join(gen, WRAPPER_PROPS), 'utf8');
        const read = readWrapper('', props, true);
        if (!read || !('dist' in read))
          throw new Error(`the generated wrapper was refused: ${JSON.stringify(read)}`);
        const d = read.dist;
        let probeRoot = '';
        const r = await runBashAs(
          'builder',
          'export GRADLE_USER_HOME="$AOM_GRADLE_HOME"; ./gradlew --offline --version 2>&1; echo "GUH=${GRADLE_USER_HOME:-unset}"',
          {
            scrub: true,
            env: javaEnv,
            // a linked worktree, like a real card shift: with the scrub on, the shell does not start in a plain clone
            linkedNode: true,
            afterSettings: () => {
              const cwd = join(probeRoot, 'worktrees', 'P-1', 'X-1');
              mkdirSync(join(cwd, 'gradle', 'wrapper'), { recursive: true });
              for (const f of [
                'gradlew',
                'settings.gradle',
                WRAPPER_PROPS,
                'gradle/wrapper/gradle-wrapper.jar',
              ])
                cpSync(join(gen, f), join(cwd, f));
            },
            before: (root) => {
              probeRoot = root;
              // what placeWrapperDist leaves: the unpacked distribution and the .ok marker in the hash folder
              const hashDir = join(root, 'cache', 'gradle', 'wrapper', 'dists', d.distName, d.hash);
              mkdirSync(hashDir, { recursive: true });
              cpSync(gradleHome, join(hashDir, `gradle-${d.version}`), { recursive: true });
              writeFileSync(join(hashDir, `${d.zipName}.ok`), '');
            },
          },
        );
        expect(r.output, r.stderr).toContain(`Gradle ${d.version}`);
        expect(r.output, r.stderr).not.toMatch(/Downloading|services\.gradle\.org/);
        // the folder came through AOM_GRADLE_HOME (the scrub removes GRADLE_USER_HOME itself)
        expect(r.output, r.stderr).toContain(`GUH=${join(probeRoot, 'cache', 'gradle')}`);
      } finally {
        rmSync(gen, { recursive: true, force: true });
      }
    }, 600_000);
  },
);

describe.skipIf(!enabled)(
  'gate-fixes-1: a working @mention in the real Claude Code sandbox (skipped without claude + bwrap)',
  () => {
    const heads = (cwd: string) => {
      const admin = spawnSync('git', ['-C', cwd, 'rev-parse', '--absolute-git-dir'], {
        encoding: 'utf8',
      }).stdout.trim();
      const read = (f: string) => spawnSync('cat', [f], { encoding: 'utf8' }).stdout;
      return `${read(join(admin, 'HEAD'))}|${read(join(admin, '..', '..', 'HEAD'))}`;
    };
    const mention = (command: string) => runBashAs('builder', command, { linkedNode: true, mention: true });

    it('F4: the mention commits in the card worktree (no "Read-only file system")', async () => {
      const r = await mention(
        'echo "- mention-edit" >> package.json && git add package.json && git -c user.email=a@b.c -c user.name=a commit -qm mention-edit && git log --oneline -1',
      );
      expect(r.output, r.stderr).not.toContain('Read-only file system');
      expect(r.output, r.stderr).toContain('mention-edit');
      expect(
        spawnSync('git', ['-C', r.cwd, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).stdout.trim(),
      ).toBe('mention-edit');
    }, 120_000);

    it('F1b: the table forms are denied, and a wrapper is stopped by the read-only HEAD files', async () => {
      for (const c of ['git -C . switch -c gate-m1', 'GIT_DIR=.git git checkout -b gate-m2']) {
        const r = await mention(c);
        expect(r.output, `${c}: ${r.stderr}`).toMatch(/denied/i);
      }
      // a wrapper no rule can name: the OS fence (read-only HEAD files) stops it, and nothing moved
      const w = await mention('sh -c "git switch -c gate-m3"; echo EXIT=$?');
      const before = heads(w.cwd);
      expect(w.output, w.stderr).toMatch(/unable to update HEAD|denied/i);
      expect(before).toContain('ref: refs/heads/X-1');
      const repo = join(w.cwd, '..', '..', '..', 'repos', 'P-1');
      const m = await mention(`sh -c "git -C ${repo} symbolic-ref HEAD refs/heads/gate-m4"; echo EXIT=$?`);
      expect(m.output, m.stderr).not.toContain('EXIT=0');
      expect(heads(m.cwd)).toContain('ref: refs/heads/main');
      expect(heads(m.cwd)).not.toContain('gate-m');
    }, 300_000);
  },
);
