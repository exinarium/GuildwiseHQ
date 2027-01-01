import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { BRIDGE_PORT, launchInHarnessSandbox, probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { jvmProxyArgs } from '../src/sandbox/java-proxy.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { probeScript, probeTargets, probeVerdict } from '../src/sandbox/write-probe.ts';
import { homeTemp } from './bin-home.ts';
import { fakeApi, fakeServers } from './fake-claude-api.ts';
import { cleanupTmp } from './helpers.ts';

cleanupTmp();

/**
 * The agent box with the REAL Claude Code of this machine (AOM_REAL_CLAUDE_BIN, e.g. ~/.local/bin/claude) against a fake API
 * on 127.0.0.1: the fake model runs one Bash command that writes a marker into the session's own folders and tries a canary in
 * every folder outside its write list. For the builder and the tester (they edit), the reviewer and the pre-reviewer (they do
 * not), with the runtime's `scrubSubprocessEnv` on and off (the launched environment has the variable exactly when it is on):
 * - the session's own home, scratch, temp folder and the shared cache are written;
 * - the worktree is written only by a role that edits (and its `git commit` works);
 * - the account's home, its settings and programs folders, a tool folder, the runner's data folder, a main clone and the
 *   system folders the account can write are not.
 * The host checks the files, never the shell's output. Skipped without AOM_REAL_CLAUDE_BIN or a working bubblewrap; no tokens
 * are spent.
 */
const REAL = process.env.AOM_REAL_CLAUDE_BIN;
const ok =
  !!REAL && existsSync(REAL) && process.platform === 'linux' && probeBwrap().ok && probeHarnessSandbox().ok;

// the built-in tester has the edit tool and may commit (its worktree is writable, only HEAD stays fenced); the reviewer and
// the pre-reviewer have neither, so their worktree is read-only
const ROLES = [
  { key: 'builder', edits: true },
  { key: 'tester', edits: true },
  { key: 'reviewer', edits: false },
  { key: 'pre_reviewer', edits: false },
] as const;

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

describe.skipIf(!ok)('the agent box with the real Claude Code keeps the shell inside its write list', () => {
  for (const r of ROLES)
    for (const scrub of [true, false])
      it(`${r.key}, scrub setting ${scrub ? 'on' : 'off'}`, async () => {
        const perms = BUILTIN_ROLES.find((x) => x.key === r.key)?.permissions;
        expect(perms).toBeDefined();
        // under the account's home, not /tmp: a box's own /tmp would hide a write there
        const home = realpathSync(homeTemp('aom-abr-'));
        const policy = join(home, '.config', 'aom-runner');
        mkdirSync(policy, { recursive: true });
        const root = join(home, '.aom-runner');
        const paths = runnerPaths(root);
        const sb = await ensureSandbox(paths, '019e3f6a-7b1c-7a2d-8c3e-0123456789a1', 'Bob');
        // a card's worktree: a linked worktree of a main clone (its `.git` is a file; the metadata lives in the clone)
        const clone = join(home, 'src', 'repo');
        const tools = join(home, '.local', 'share', 'guildwise', 'toolchains');
        for (const d of [join(home, '.local', 'lib'), clone, tools]) mkdirSync(d, { recursive: true });
        const git = (dir: string, ...a: string[]) =>
          execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        git(clone, 'init', '-q');
        git(
          clone,
          '-c',
          'user.email=t@example.test',
          '-c',
          'user.name=t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'base',
        );
        const cwd = join(root, 'worktrees', 'P-1a2b3c4d', 'P-1');
        mkdirSync(dirname(cwd), { recursive: true });
        git(clone, 'worktree', 'add', '-q', '-b', 'card/p-1', cwd);
        const commits = () => git(cwd, 'rev-list', '--count', 'HEAD');
        expect(commits()).toBe('1');
        // the fake account's folders, the real account's own folders and the system folders it can write
        const targets = [
          ...probeTargets({ accountHome: home, runnerRoot: root, toolchainsRoot: tools, mainClone: clone }),
          ...probeTargets({ accountHome: homedir(), runnerRoot: root, toolchainsRoot: tools }),
        ].filter((t, i, all) => all.findIndex((u) => u.dir === t.dir) === i);
        expect(targets.map((t) => t.label)).toEqual(
          expect.arrayContaining([
            'the settings folder in that home',
            'the program libraries in that home',
            'the Guildwise tool folder',
            'the main repository clone',
          ]),
        );
        const token = `abr${Date.now().toString(36)}`;
        const mark = (d: string) => join(d, `.own-${token}`);
        const own = [sb.home, sb.scratch, sb.tmp, ...(sb.cacheRoot ? [sb.cacheRoot] : [])];
        // every role tries a compound command and a commit: it lands only for a role that may commit
        const commit = `cd ${sq(cwd)} && git -c user.email=t@example.test -c user.name=t commit -q --allow-empty -m probe`;
        // GWP-922: the JVM proxy (and the Maven repository) reach the Bash shell, with the scrub on and off
        const jvmFile = join(sb.scratch, `jvm-${token}`);
        const mavenFile = join(sb.scratch, `maven-${token}`);
        const command = [
          ...own.map((d) => `(: > ${sq(mark(d))}) 2>/dev/null`),
          `(: > ${sq(mark(cwd))}) 2>/dev/null`,
          `(${commit}) 2>/dev/null`,
          `printenv JDK_JAVA_OPTIONS > ${sq(jvmFile)}; printenv AOM_MAVEN_REPO > ${sq(mavenFile)}`,
          probeScript(targets, token),
        ].join('\n');
        const api = await fakeApi(command);
        const saved = process.env.AOM_RUNNER_POLICY_DIR;
        process.env.AOM_RUNNER_POLICY_DIR = policy;
        process.env.AOM_CLAUDE_SMOKE = '1';
        let wrote: string[] = [];
        let launched: Record<string, string | undefined> | undefined;
        try {
          const adapter = new ClaudeCodeAdapter(
            // the runtime setting is what sets (or leaves out) the variable in the session's environment
            ClaudeRuntimeConfigSchema.parse({
              bin: 'claude',
              sandbox: 'required',
              authMode: 'api_key',
              apiKey: 'sk-ant-api03-abr-dummy',
              scrubSubprocessEnv: scrub,
            }),
            paths,
            {
              home,
              pathVar: `${dirname(REAL as string)}:/usr/bin:/bin`,
              modelUpstream: api.url,
              proxyTest: { allowPrivate: true },
              // the real launch; the test keeps the environment the box starts Claude Code with
              launch: async (o: Parameters<typeof launchInHarnessSandbox>[0]) => {
                const l = await launchInHarnessSandbox(o);
                launched = l.command.env;
                return l;
              },
            } as never,
          );
          const session = await adapter.start({
            shiftId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
            prompt: 'Run the command the tools give you.',
            instructionsMarkdown: '',
            cwd,
            sandbox: sb,
            agent: {
              agentId: 'a',
              name: 'Bob',
              roleKey: r.key,
              seniority: 'senior',
              runtime: 'claude-code',
              model: 'claude-opus-5-5',
              skills: [],
              permissions: perms,
              isDevops: false,
            },
            env: { PATH: '/usr/bin:/bin' },
            addDirs: [],
            readDirs: [],
            maxShiftMinutes: 5,
          } as never);
          for await (const e of session.events()) {
            if (process.env.ABR_DEBUG) process.stdout.write(`EV ${JSON.stringify(e).slice(0, 400)}\n`);
          }
        } finally {
          wrote = probeVerdict(targets, token);
          for (const s of fakeServers) s.close();
          delete process.env.AOM_CLAUDE_SMOKE;
          if (saved === undefined) delete process.env.AOM_RUNNER_POLICY_DIR;
          else process.env.AOM_RUNNER_POLICY_DIR = saved;
        }
        // the session ran in the box, with the variable set exactly when the setting is on
        expect(launched, 'started through the box').toBeDefined();
        expect(launched?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe(scrub ? '1' : undefined);
        // the shell ran (the fake model got its tool result)
        expect(api.results.length, 'the Bash command ran').toBe(1);
        expect(wrote, 'written outside the write list').toEqual([]);
        for (const d of own) expect(existsSync(mark(d)), `own folder ${d}`).toBe(true);
        expect(existsSync(mark(cwd)), 'the worktree').toBe(r.edits);
        expect(commits(), 'git commit in the worktree').toBe(r.edits ? '2' : '1');
        expect(git(cwd, 'symbolic-ref', 'HEAD'), 'the branch stays checked out').toBe('refs/heads/card/p-1');
        expect(launched?.JDK_JAVA_OPTIONS).toBe(jvmProxyArgs(BRIDGE_PORT).join(' '));
        const jvm = readFileSync(jvmFile, 'utf8').trim();
        expect(jvm, 'JDK_JAVA_OPTIONS in the Bash shell').toBe(jvmProxyArgs(BRIDGE_PORT).join(' '));
        expect(jvm).toContain('-Dhttps.proxyHost=127.0.0.1');
        expect(jvm).toContain('-Djdk.http.auth.tunneling.disabledSchemes=');
        expect(readFileSync(mavenFile, 'utf8').trim(), 'AOM_MAVEN_REPO in the Bash shell').toBe(
          sb.cacheRoot ? join(sb.cacheRoot, 'maven') : '',
        );
      }, 180_000);
});
