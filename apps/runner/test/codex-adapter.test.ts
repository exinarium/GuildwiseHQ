import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { codexRoleProblem, costUsdMicros, isCostUnknown } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { sweepSessionDirs } from '../src/adapters/claude-session-settings.ts';
import {
  buildCodexCommand,
  buildCodexHarnessCommand,
  CODEX_AOM_ONLY_FORM_NOTE,
  CodexAdapter,
  type CodexHost,
  codexFilesystem,
  codexHomeOf,
  codexLoginUpstream,
  codexPermissions,
  codexRules,
  codexSkillsDirOf,
  detectCodex,
  tomlValue,
} from '../src/adapters/codex.ts';
import {
  CodexStreamParser,
  codexUsageLimit,
  isCodexAuthFailureText,
} from '../src/adapters/codex-stream-parser.ts';
import { type HarnessLaunch, harnessCliEnv } from '../src/adapters/harness-session.ts';
import { CODEX_DEF, LoginAccountRegistry } from '../src/adapters/login-accounts.ts';
import { buildAdapters } from '../src/adapters/registry.ts';
import { START_FAILURE } from '../src/adapters/start-failure.ts';
import type { ChatStartInput, RuntimeEvent, RuntimeSession, ShiftStartInput } from '../src/adapters/types.ts';
import type { codexResponseGate } from '../src/box/codex-exec-gate.ts';
import type { MacScopedLaunch } from '../src/box/macos-launch.ts';
import { RunnerConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { protectedGitPaths } from '../src/git/harden.ts';
import { runnerPaths } from '../src/paths.ts';
import { type EgressRoute, RouteCredentialError } from '../src/sandbox/egress-proxy.ts';
import { harnessBwrapArgs, harnessMounts } from '../src/sandbox/harness-sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { redact, unregisterSecret } from '../src/secrets/redact.ts';
import { binHome } from './bin-home.ts';
import { cleanupTmp, makeConfig, readJsonLines, tmp } from './helpers.ts';
import { expectScopedWrites } from './scoped-box-check.ts';
import { sealOrg } from './seal-helpers.ts';

cleanupTmp();

/** The real bubblewrap can make a box here (Linux, unprivileged user namespaces). */
const BWRAP_PROBE = ['--unshare-user', '--unshare-net', '--ro-bind', '/', '/', '--', '/bin/true'];
const realBwrap = process.platform === 'linux' && spawnSync('bwrap', BWRAP_PROBE).status === 0;

// ------------------------------------------------------------------------------------------------- the fake codex

interface FakeMode {
  /** JSONL lines printed by `codex exec`. */
  lines?: string[];
  exit?: number;
  stderr?: string;
  /** `codex sandbox -- true` fails with this text. */
  sandboxFail?: string;
  /** Written to `$CODEX_HOME/auth.json` while `codex exec` runs (a refresh, or a file the agent wrote). */
  authTo?: string;
  /** Replace `$CODEX_HOME/auth.json` by a rename (as a CLI that rewrites the file atomically does). */
  authByRename?: boolean;
  /** A session whose prompt contains WAIT runs until this file exists, then records what it sees in `ends.jsonl`. */
  waitFile?: string;
}

interface Recorded {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: string;
  agentsMd: string | null;
  authJson: string | null;
  skills: string[];
  rules: string | null;
}

/**
 * A `codex` that is a node script: `--version`, `sandbox` (the runner's self-test) and `exec` (prints the JSONL of
 * `fake.json` and records its argv, environment, cwd, stdin and what it finds in CODEX_HOME and HOME).
 */
function fakeCodex(mode: FakeMode = {}): {
  bin: string;
  dir: string;
  setMode: (m: FakeMode) => void;
  calls: () => Recorded[];
  ends: () => Recorded[];
} {
  // runner-bare-bin (R3): a fake binary outside the world-writable /tmp
  const dir = binHome();
  const bin = join(dir, 'codex');
  const modeFile = join(dir, 'fake.json');
  const calls = join(dir, 'calls.jsonl');
  writeFileSync(modeFile, JSON.stringify(mode));
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = ${JSON.stringify(dir)};
const mode = JSON.parse(fs.readFileSync(path.join(dir, 'fake.json'), 'utf8'));
const argv = process.argv.slice(2);
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
if (argv[0] === '--version') { console.log('codex-cli 0.163.0'); process.exit(0); }
if (argv[0] === 'sandbox') {
  if (mode.sandboxFail) { console.error(mode.sandboxFail); process.exit(1); }
  process.exit(0);
}
let stdin = '';
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  const home = process.env.CODEX_HOME || '';
  const skills = () => {
    try { return fs.readdirSync(path.join(process.env.HOME || '', '.agents', 'skills')).sort(); } catch { return []; }
  };
  const seen = () => ({
    agentsMd: read(path.join(home, 'AGENTS.md')), authJson: read(path.join(home, 'auth.json')), skills: skills(),
    rules: read(path.join(home, 'rules', 'aom.rules')),
  });
  fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({
    argv, env: process.env, cwd: process.cwd(), stdin, ...seen(),
  }) + '\\n');
  const release = mode.waitFile && stdin.includes('WAIT') ? mode.waitFile : null;
  const finish = () => {
    if (release) fs.appendFileSync(path.join(dir, 'ends.jsonl'), JSON.stringify({ stdin, ...seen() }) + '\\n');
    if (mode.authTo && mode.authByRename) {
      fs.writeFileSync(path.join(home, 'auth.json.tmp'), mode.authTo);
      fs.renameSync(path.join(home, 'auth.json.tmp'), path.join(home, 'auth.json'));
    } else if (mode.authTo) fs.writeFileSync(path.join(home, 'auth.json'), mode.authTo);
    for (const l of mode.lines || []) console.log(l);
    if (mode.stderr) console.error(mode.stderr);
    process.exit(mode.exit || 0);
  };
  if (!release) return finish();
  const t = setInterval(() => { if (fs.existsSync(release)) { clearInterval(t); finish(); } }, 20);
});
`,
  );
  chmodSync(bin, 0o755);
  return {
    bin,
    dir,
    setMode: (m) => writeFileSync(modeFile, JSON.stringify(m)),
    ends: () => readJsonLines<Recorded>(join(dir, 'ends.jsonl')),
    calls: () => readJsonLines<Recorded>(calls),
  };
}

const j = (o: object): string => JSON.stringify(o);
const OK_LINES = [
  j({ type: 'thread.started', thread_id: '01a166aa-c955-7242-8bbe-de9be3f4f8f3' }),
  j({ type: 'turn.started' }),
  j({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'thinking' } }),
  j({
    type: 'item.started',
    item: {
      id: 'item_1',
      type: 'command_execution',
      command: 'ls',
      aggregated_output: '',
      exit_code: null,
      status: 'in_progress',
    },
  }),
  j({
    type: 'item.completed',
    item: {
      id: 'item_1',
      type: 'command_execution',
      command: 'ls',
      aggregated_output: 'a\nb\n',
      exit_code: 0,
      status: 'completed',
    },
  }),
  j({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'all done' } }),
  j({
    type: 'turn.completed',
    usage: {
      input_tokens: 1000,
      cached_input_tokens: 600,
      cache_write_input_tokens: 0,
      output_tokens: 50,
      reasoning_output_tokens: 10,
    },
  }),
];

const PERMS = {
  allowedTools: ['read', 'edit', 'shell'],
  deniedShellPatterns: ['git push*', 'git rebase*', 'rm -rf /*', 'sudo *'],
  writableGlobs: null,
  mayCommit: true,
  browser: false,
  riskTiers: ['small', 'large'],
  readOrgRepos: false,
  repoIds: null,
};

interface Rig {
  adapter: CodexAdapter;
  fake: ReturnType<typeof fakeCodex>;
  root: string;
  login: string;
  sandbox: ShiftStartInput['sandbox'];
  cwd: string;
  parent: NodeJS.ProcessEnv;
}

function rig(
  opts: {
    mode?: FakeMode;
    authMode?: 'login' | 'api_key';
    apiKey?: string;
    noLogin?: boolean;
    sandbox?: 'native' | 'harness';
    host?: CodexHost;
  } = {},
): Rig {
  const fake = fakeCodex(opts.mode ?? { lines: OK_LINES });
  const root = tmp('aom-codex-root-');
  const home = tmp('aom-codex-home-');
  const loginDir = join(home, '.codex');
  mkdirSync(loginDir, { recursive: true });
  const login = join(loginDir, 'auth.json');
  if (!opts.noLogin)
    writeFileSync(login, j({ tokens: { access_token: 'user-token' }, last_refresh: '2026-01-01T00:00:00Z' }));
  const agentDir = join(root, 'agents', 'ag1');
  const sandbox = {
    home: join(agentDir, 'home'),
    configDir: join(agentDir, 'claude'),
    scratch: join(agentDir, 'scratch'),
    tmp: join(agentDir, 'tmp'),
  };
  for (const d of Object.values(sandbox)) mkdirSync(d, { recursive: true });
  const cwd = join(root, 'wt');
  mkdirSync(cwd, { recursive: true });
  const parent = {
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    RUNNER_SECRET: 'runner-secret',
    GH_TOKEN: 'gh-token',
    SSH_AUTH_SOCK: '/tmp/ssh',
  };
  const adapter = new CodexAdapter(
    {
      enabled: true,
      bin: fake.bin,
      authMode: opts.authMode ?? 'login',
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      toolchainPaths: [],
      sandbox: opts.sandbox ?? 'native',
    },
    runnerPaths(root),
    { home, parent, platform: 'linux', ...(opts.host ?? {}) },
  );
  return { adapter, fake, root, login, sandbox, cwd, parent };
}

function shiftInput(
  r: Rig,
  over: Partial<ShiftStartInput> & { permissions?: object; roleKey?: string; isDevops?: boolean } = {},
): ShiftStartInput {
  const { permissions, roleKey, isDevops, ...rest } = over;
  return {
    shiftId: 'sh1',
    prompt: 'Work card ABC-1 now',
    instructionsMarkdown: '# role',
    cwd: r.cwd,
    sandbox: r.sandbox,
    agent: {
      agentId: 'ag1',
      name: 'Ada',
      roleKey: roleKey ?? 'builder',
      seniority: 'senior',
      runtime: 'codex',
      model: 'gpt-6-sol',
      effort: 'high',
      skills: [],
      permissions: { ...PERMS, ...(permissions ?? {}) },
      ...(isDevops ? { isDevops: true } : {}),
    },
    env: {
      HOME: r.sandbox.home,
      TMPDIR: r.sandbox.tmp,
      PATH: '/runner/bin:/usr/bin',
      AOM_SHIFT_TOKEN: 'shift-token',
      AOM_SHIFT_ID: 'sh1',
      AOM_IPC_URL: 'http://127.0.0.1:1234',
      AOM_IPC_SOCKET: '/tmp/aom-ipc-x/ipc.sock',
      CLAUDE_CONFIG_DIR: r.sandbox.configDir,
    },
    addDirs: [],
    maxShiftMinutes: 5,
    ...rest,
  } as unknown as ShiftStartInput;
}

async function drain(s: RuntimeSession): Promise<RuntimeEvent[]> {
  const out: RuntimeEvent[] = [];
  for await (const e of s.events()) out.push(e);
  return out;
}

const argAfter = (argv: string[], flag: string): string | undefined => argv[argv.indexOf(flag) + 1];
const configs = (argv: string[]): string[] => argv.flatMap((a, i) => (argv[i - 1] === '-c' ? [a] : []));

// ------------------------------------------------------------------------------------------------- tests

describe('codex adapter: a shift on a fake codex binary', () => {
  it("GWP-658: Codex's own profile of a card shift denies the other vault projects and the vault's .git", async () => {
    const r = rig();
    const vault = tmp();
    for (const d of ['projects/a', 'projects/b', '.git']) mkdirSync(join(vault, d), { recursive: true });
    await drain(
      await r.adapter.start(
        shiftInput(r, {
          readDirs: [vault],
          scopedVaults: [{ dir: vault, keep: join(vault, 'projects', 'a') }],
        }),
      ),
    );
    const perms =
      configs((r.fake.calls()[0] as Recorded).argv).find((x) => x.startsWith('permissions.aom=')) ?? '';
    expect(perms).toContain(`${JSON.stringify(join(vault, 'projects', 'b'))} = "deny"`);
    expect(perms).toContain(`${JSON.stringify(join(vault, '.git'))} = "deny"`);
    expect(perms).toContain(`${JSON.stringify(vault)} = "read"`);
    expect(perms).not.toContain(JSON.stringify(join(vault, 'projects', 'a')));
  });

  it('runs `codex exec --json` with the verified flags, a private CODEX_HOME and a minimal environment', async () => {
    const r = rig();
    await r.adapter.writeInstructions(r.sandbox, '# Instructions\nbe good\n');
    const events = await drain(
      await r.adapter.start(
        shiftInput(r, {
          instructionsMarkdown: '# Instructions\nbe good\n',
          grantedSkills: [
            { name: 'demo-skill', files: { 'SKILL.md': '---\nname: demo-skill\ndescription: d\n---\nbody' } },
          ],
        }),
      ),
    );
    const [call] = r.fake.calls();
    expect(call).toBeDefined();
    const c = call as Recorded;
    // argv: exec, JSON events, no repo check, strict config, the working folder and model; the prompt comes from stdin
    expect(c.argv[0]).toBe('exec');
    expect(c.argv).toContain('--json');
    expect(c.argv).toContain('--skip-git-repo-check');
    expect(c.argv).toContain('--strict-config');
    expect(argAfter(c.argv, '--cd')).toBe(r.cwd);
    expect(c.argv).toContain('--model=gpt-6-sol');
    expect(c.argv.at(-1)).toBe('-');
    expect(c.argv).not.toContain('--sandbox'); // a permission profile does not combine with it
    expect(c.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(c.argv.join(' ')).not.toContain('Work card ABC-1'); // the prompt never shows in argv
    expect(c.stdin).toBe('Work card ABC-1 now');
    expect(c.cwd).toBe(r.cwd);
    const cfg = configs(c.argv);
    expect(cfg).toContain('approval_policy="never"');
    expect(cfg).toContain('default_permissions="aom"');
    expect(cfg).toContain('model_reasoning_effort="high"');
    expect(cfg).toContain('web_search="disabled"');
    expect(cfg).toContain('allow_login_shell=false');
    expect(cfg).toContain('cli_auth_credentials_store="file"');
    expect(cfg.find((x) => x.startsWith('permissions.aom='))).toContain('"enabled" = false');
    // the codex process: allow-listed variables, the session's, CODEX_HOME, nothing of the runner's
    // GWP-77: the session's own CODEX_HOME inside the agent's Codex home (removed when the session ended)
    expect(dirname(c.env.CODEX_HOME ?? '')).toBe(join(codexHomeOf(r.sandbox), 'aom-sessions'));
    expect(existsSync(c.env.CODEX_HOME ?? '')).toBe(false);
    expect(c.env.HOME).toBe(r.sandbox.home);
    expect(c.env.AOM_SHIFT_TOKEN).toBe('shift-token');
    expect(c.env.PATH).toBe('/runner/bin:/usr/bin');
    expect(c.env.RUNNER_SECRET).toBeUndefined();
    expect(c.env.GH_TOKEN).toBeUndefined();
    expect(c.env.SSH_AUTH_SOCK).toBeUndefined();
    expect(c.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(c.env.CODEX_API_KEY).toBeUndefined();
    expect(c.env.OPENAI_API_KEY).toBeUndefined();
    // the shell's environment is set in full, without the codex-only variables
    const shellPolicy = cfg.find((x) => x.startsWith('shell_environment_policy=')) ?? '';
    expect(shellPolicy).toContain('"inherit" = "none"');
    expect(shellPolicy).toContain('"AOM_SHIFT_TOKEN" = "shift-token"');
    expect(shellPolicy).toContain('"AOM_IPC_SOCKET"');
    expect(shellPolicy).not.toMatch(
      /RUNNER_SECRET|CODEX_HOME|CODEX_API_KEY|CLAUDE_CONFIG_DIR|runner-secret|gh-token/,
    );
    // instructions: the shared renderer's text, verbatim, as the global AGENTS.md of the session's own home (none shared)
    expect(c.agentsMd).toBe('# Instructions\nbe good\n');
    expect(existsSync(join(r.sandbox.home, '..', 'codex', 'AGENTS.md'))).toBe(false);
    // skills: the USER-scope folder inside the agent's private HOME, nothing in the worktree
    expect(c.skills).toEqual(['demo-skill']);
    expect(codexSkillsDirOf(r.sandbox)).toBe(join(r.sandbox.home, '.agents', 'skills'));
    expect(existsSync(join(r.cwd, '.agents'))).toBe(false);
    // the owner's login was copied in privately (mode 0600), the rules are there
    expect(c.authJson).toContain('user-token');
    expect(statSync(join(codexHomeOf(r.sandbox), 'auth.json')).mode & 0o777).toBe(0o600);
    expect(c.rules).toContain('prefix_rule(pattern=["aom"], decision="allow")');
    expect(c.rules).toContain('pattern=["git","push"], decision="forbidden"');
    // the events
    expect(events.map((e) => e.kind)).toEqual([
      'session',
      'thinking',
      'tool',
      'toolresult',
      'progress',
      'usage',
      'final',
      'exit',
    ]);
    expect(events[0]).toEqual({ kind: 'session', runtimeSessionId: '01a166aa-c955-7242-8bbe-de9be3f4f8f3' });
    expect(events[2]).toEqual({ kind: 'tool', name: 'Bash', summary: 'ls', id: 'item_1' });
    expect(events[3]).toEqual({ kind: 'toolresult', id: 'item_1', bytes: 4 });
    expect(events.at(-3)).toMatchObject({
      kind: 'usage',
      usage: {
        inputTokens: 400,
        cacheReadTokens: 600,
        cacheWriteTokens: 0,
        outputTokens: 50,
        model: 'codex:gpt-6-sol',
      },
    });
    expect(events.at(-2)).toEqual({ kind: 'final', text: 'all done' });
    expect(events.at(-1)).toEqual({ kind: 'exit', code: 0 });
  });

  it('resumes a thread with `resume <id> -` and replaces the skills of an earlier shift', async () => {
    const r = rig();
    const skills = (names: string[]) =>
      names.map((name) => ({ name, files: { 'SKILL.md': `---\nname: ${name}\ndescription: d\n---\n` } }));
    await drain(await r.adapter.start(shiftInput(r, { grantedSkills: skills(['one', 'two']) })));
    await drain(
      await r.adapter.start(
        shiftInput(r, {
          resumeSessionId: '0190aaaa-1111-7222-8333-444455556666',
          grantedSkills: skills(['two']),
        }),
      ),
    );
    const calls = r.fake.calls();
    expect(calls[0]?.skills).toEqual(['one', 'two']);
    expect(calls[1]?.skills).toEqual(['two']);
    const argv = calls[1]?.argv ?? [];
    expect(argv.slice(-4)).toEqual(['resume', '--', '0190aaaa-1111-7222-8333-444455556666', '-']);
    expect(argv.indexOf('--json')).toBeLessThan(argv.indexOf('resume'));
  });

  it('hands a refreshed login back to the owner, and never overwrites a fresher private copy', async () => {
    const r = rig();
    await drain(await r.adapter.start(shiftInput(r)));
    const mine = join(codexHomeOf(r.sandbox), 'auth.json');
    // codex refreshed the token during the session
    writeFileSync(mine, j({ tokens: { access_token: 'refreshed' }, last_refresh: '2026-06-01T00:00:00Z' }));
    await drain(await r.adapter.start(shiftInput(r)));
    expect(readFileSync(r.login, 'utf8')).toContain('refreshed');
    expect(readFileSync(mine, 'utf8')).toContain('refreshed');
  });

  describe('a login an agent session left behind (security review finding 5)', () => {
    const jwt = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`;
    const OWNER = {
      OPENAI_API_KEY: null,
      tokens: {
        id_token: jwt('owner-sub'),
        access_token: 'owner-access-token',
        refresh_token: 'owner-refresh-token',
        account_id: 'acct-owner',
      },
      last_refresh: '2026-01-01T00:00:00Z',
    };
    const REFRESHED = {
      ...OWNER,
      tokens: {
        ...OWNER.tokens,
        access_token: 'refreshed-access-token',
        refresh_token: 'rotated-refresh-token',
      },
      last_refresh: '2026-06-01T00:00:00Z',
    };
    /** One session during which the file is written, as a refresh by the CLI or an edit by the agent would leave it. */
    const handBack = async (left: unknown) => {
      const warnings: string[] = [];
      const r = rig({
        mode: { lines: OK_LINES, authTo: typeof left === 'string' ? left : j(left as object) },
        host: { warn: (m) => warnings.push(m) },
      });
      writeFileSync(r.login, j(OWNER));
      await drain(await r.adapter.start(shiftInput(r)));
      return { r, warnings, owner: () => JSON.parse(readFileSync(r.login, 'utf8')) };
    };

    it('takes a plausible refresh (the refresh token rotates) and keeps what else the file says', async () => {
      const x = await handBack(REFRESHED);
      expect(x.owner().tokens).toMatchObject({
        access_token: 'refreshed-access-token',
        refresh_token: 'rotated-refresh-token',
        account_id: 'acct-owner',
      });
      expect(x.warnings).toEqual([]);
    });

    it('does not take one for another account, with an API key set, a refresh time in the future, or the wrong shape', async () => {
      const cases: Array<[string, unknown]> = [
        [
          'another account id',
          { ...REFRESHED, tokens: { ...REFRESHED.tokens, account_id: 'acct-attacker' } },
        ],
        ['another subject', { ...REFRESHED, tokens: { ...REFRESHED.tokens, id_token: jwt('attacker-sub') } }],
        ['an API key added', { ...REFRESHED, OPENAI_API_KEY: 'sk-attacker-key-0123456789' }],
        ['a refresh time next year', { ...REFRESHED, last_refresh: '2999-01-01T00:00:00Z' }],
        ['an unknown token field', { ...REFRESHED, tokens: { ...REFRESHED.tokens, extra: 'x'.repeat(20) } }],
        [
          'a token with a space',
          { ...REFRESHED, tokens: { ...REFRESHED.tokens, access_token: 'two words here' } },
        ],
        ['an object where a scalar belongs', { ...REFRESHED, auth_mode: { a: 1 } }],
        [
          'no refresh token any more',
          { ...REFRESHED, tokens: { ...REFRESHED.tokens, refresh_token: undefined } },
        ],
        ['not JSON', 'attacker text'],
      ];
      for (const [name, left] of cases) {
        const x = await handBack(left);
        expect(x.owner().tokens.access_token, name).toBe('owner-access-token');
        // an unreadable file is not even a candidate (it has no refresh time), the rest are refused with a reason
        if (name !== 'not JSON') expect(x.warnings.length, name).toBeGreaterThan(0);
      }
    });

    it('does not start the next session from a private copy that fails the same checks', async () => {
      const r = rig();
      await drain(await r.adapter.start(shiftInput(r)));
      const mine = join(codexHomeOf(r.sandbox), 'auth.json');
      // the agent wrote a login for another account, dated far ahead so that it looks fresher than the owner's
      writeFileSync(
        mine,
        j({
          ...REFRESHED,
          tokens: { ...REFRESHED.tokens, account_id: 'acct-attacker' },
          last_refresh: '2999-01-01T00:00:00Z',
        }),
      );
      writeFileSync(r.login, j(OWNER));
      await drain(await r.adapter.start(shiftInput(r)));
      expect(r.fake.calls().at(-1)?.authJson).toContain('owner-access-token');
      expect(r.fake.calls().at(-1)?.authJson).not.toContain('acct-attacker');
    });

    it('registers the tokens with the redactor', async () => {
      const x = await handBack(REFRESHED);
      for (const t of [
        'owner-access-token',
        'refreshed-access-token',
        'rotated-refresh-token',
        'owner-refresh-token',
      ]) {
        expect(redact(`401 for token ${t}`), t).not.toContain(t);
        unregisterSecret(t);
      }
      void x;
    });
  });

  describe('the main sign-in is signed out while a shift runs', () => {
    const AUTH_401 = [
      j({ type: 'thread.started', thread_id: 't1' }),
      j({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } }),
    ];
    /** A rig whose host knows the main account, as the runner's does. */
    const withAccounts = (mode: FakeMode) => {
      const r = rig({ mode });
      const home = dirname(dirname(r.login));
      const accounts = new LoginAccountRegistry({
        def: CODEX_DEF,
        home,
        accounts: () => [],
        mainFolder: () => dirname(r.login),
      });
      (r.adapter as unknown as { host: CodexHost }).host.accounts = accounts;
      return { r, accounts };
    };
    /** Starts a session that runs until released, signs the owner out meanwhile, then lets it end. */
    const signOutDuring = async (r: Rig, release: string) => {
      const session = await r.adapter.start(shiftInput(r, { prompt: 'Work card ABC-1 WAIT' }));
      const events = drain(session);
      const deadline = Date.now() + 10_000;
      while (r.fake.calls().length === 0 && Date.now() < deadline)
        await new Promise((s) => setTimeout(s, 20));
      rmSync(r.login, { force: true });
      writeFileSync(release, '');
      return events;
    };

    it('ends normally on its private copy, and its refreshed copy never brings the sign-in back', async () => {
      const r = rig();
      const release = join(r.root, 'release');
      r.fake.setMode({
        lines: OK_LINES,
        waitFile: release,
        authTo: j({ tokens: { access_token: 'refreshed' }, last_refresh: '2026-06-01T00:00:00Z' }),
      });
      const events = await signOutDuring(r, release);
      expect(events.at(-1)).toEqual({ kind: 'exit', code: 0 });
      expect(existsSync(r.login)).toBe(false);
      // the next shift takes the existing not-signed-in path at once, it does not wait
      await expect(r.adapter.start(shiftInput(r))).rejects.toThrow(/not signed in/);
    });

    it('a login failure after the sign-out counts as not signed in, not as an expired login', async () => {
      const { r, accounts } = withAccounts({ lines: OK_LINES });
      const release = join(r.root, 'release');
      expect(accounts.main.auth.state).toBe('ok');
      r.fake.setMode({ lines: AUTH_401, exit: 1, waitFile: release });
      const events = await signOutDuring(r, release);
      expect(events.at(-1)).toMatchObject({ kind: 'exit', authFailed: true });
      expect(accounts.main.auth.state).toBe('none');
    });

    it('a login failure with the sign-in still there is still an expired login', async () => {
      const { r, accounts } = withAccounts({ lines: AUTH_401, exit: 1 });
      await drain(await r.adapter.start(shiftInput(r)));
      expect(accounts.main.auth.state).toBe('expired');
    });

    it('a session busy during the sign-out leaves no copy behind, and signing in again works at once', async () => {
      const r = rig();
      const release = join(r.root, 'release');
      r.fake.setMode({
        lines: OK_LINES,
        waitFile: release,
        authTo: j({ tokens: { access_token: 'refreshed' }, last_refresh: '2026-06-01T00:00:00Z' }),
      });
      await signOutDuring(r, release);
      const mine = join(codexHomeOf(r.sandbox), 'auth.json');
      expect(existsSync(mine)).toBe(false);
      expect(existsSync(r.login)).toBe(false);
      // signed in again: the next shift gets a copy of the new sign-in
      const fresh = j({ tokens: { access_token: 'new-login' }, last_refresh: '2026-07-01T00:00:00Z' });
      writeFileSync(r.login, fresh);
      r.fake.setMode({ lines: OK_LINES });
      const events = await drain(await r.adapter.start(shiftInput(r)));
      expect(events.at(-1)).toEqual({ kind: 'exit', code: 0 });
      expect(readFileSync(mine, 'utf8')).toBe(fresh);
    });

    it('a terminal sign-out removes every agent’s copy before the not-signed-in refusal', async () => {
      const r = rig();
      await drain(await r.adapter.start(shiftInput(r)));
      const other = join(r.root, 'agents', 'ag2', 'codex');
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, 'auth.json'), readFileSync(r.login));
      const named = join(r.root, 'agents', 'ag2', 'codex-acct-k');
      mkdirSync(named, { recursive: true });
      writeFileSync(join(named, 'auth.json'), readFileSync(r.login));
      rmSync(r.login);
      await expect(r.adapter.start(shiftInput(r))).rejects.toThrow(/not signed in/);
      expect(existsSync(join(codexHomeOf(r.sandbox), 'auth.json'))).toBe(false);
      expect(existsSync(join(other, 'auth.json'))).toBe(false);
      expect(existsSync(join(named, 'auth.json'))).toBe(true);
    });

    it('preparing a session without the owner’s sign-in removes the agent’s old copy', async () => {
      const r = rig();
      await drain(await r.adapter.start(shiftInput(r)));
      const mine = join(codexHomeOf(r.sandbox), 'auth.json');
      expect(existsSync(mine)).toBe(true);
      rmSync(r.login);
      await (r.adapter as unknown as { prepareLogin: (h: string) => Promise<void> }).prepareLogin(
        codexHomeOf(r.sandbox),
      );
      expect(existsSync(mine)).toBe(false);
    });
  });

  it('api_key mode passes CODEX_API_KEY and forces the API login; no login file is read', async () => {
    const r = rig({ authMode: 'api_key', apiKey: 'sk-test-key', noLogin: true });
    await drain(await r.adapter.start(shiftInput(r)));
    const c = r.fake.calls()[0] as Recorded;
    expect(c.env.CODEX_API_KEY).toBe('sk-test-key');
    expect(c.authJson).toBeNull();
    expect(configs(c.argv)).toContain('forced_login_method="api"');
    expect(c.argv.join(' ')).not.toContain('sk-test-key');
    expect(JSON.stringify(configs(c.argv))).not.toContain('sk-test-key');
  });

  it('refuses a shift when nobody is signed in, and says how to fix it', async () => {
    const r = rig({ noLogin: true });
    await expect(r.adapter.start(shiftInput(r))).rejects.toThrow(/not signed in.*codex login/);
    const caps = await r.adapter.capabilities();
    expect(caps).toMatchObject({ available: false, auth: 'expired' });
  });

  it('maps a login failure to authFailed (the shift is put back, not counted as a crash)', async () => {
    const r = rig({
      mode: {
        lines: [
          j({ type: 'thread.started', thread_id: 't1' }),
          j({ type: 'error', message: 'Reconnecting... 1/5 (unexpected status 401 Unauthorized)' }),
          j({
            type: 'turn.failed',
            error: {
              message:
                'unexpected status 401 Unauthorized: Incorrect API key provided: sk-abc123456789012345678901',
            },
          }),
        ],
        exit: 1,
      },
    });
    const events = await drain(await r.adapter.start(shiftInput(r)));
    const exit = events.at(-1);
    expect(exit).toMatchObject({ kind: 'exit', code: 1, authFailed: true });
    expect((exit as { error: string }).error).toContain('401');
    expect((exit as { error: string }).error).not.toContain('sk-abc123456789012345678901'); // redacted
    // the runtime now reports itself as signed out until the login file changes
    expect(await r.adapter.capabilities()).toMatchObject({ available: false, auth: 'expired' });
    writeFileSync(r.login, j({ last_refresh: '2026-07-01T00:00:00Z', tokens: { access_token: 'new' } }));
    expect(await r.adapter.capabilities()).toMatchObject({ available: true, auth: 'ok' });
  });

  it('maps a usage limit to usageLimit', async () => {
    const r = rig({
      mode: {
        lines: [
          j({
            type: 'turn.failed',
            error: { message: "You've hit your usage limit. Try again in 2 hours 5 minutes." },
          }),
        ],
        exit: 1,
      },
    });
    const events = await drain(await r.adapter.start(shiftInput(r)));
    const exit = events.at(-1) as Extract<RuntimeEvent, { kind: 'exit' }>;
    expect(exit.code).toBe(1);
    expect(exit.authFailed).toBeUndefined();
    const until = Date.parse(exit.usageLimit?.until ?? '');
    expect(until - Date.now()).toBeGreaterThan(2 * 3600_000);
    expect(until - Date.now()).toBeLessThan(2.2 * 3600_000);
  });

  it('reports an ordinary failure with its text and the exit code', async () => {
    const r = rig({
      mode: {
        lines: [j({ type: 'turn.failed', error: { message: 'the model is overloaded' } })],
        exit: 1,
        stderr: 'boom',
      },
    });
    const events = await drain(await r.adapter.start(shiftInput(r)));
    expect(events.at(-1)).toMatchObject({ kind: 'exit', code: 1 });
    expect((events.at(-1) as { error: string }).error).toContain('the model is overloaded');
    expect(events.at(-1)).not.toHaveProperty('authFailed');
  });

  it('reports a spawn failure as startFailed', async () => {
    const r = rig();
    const adapter = new CodexAdapter(
      { enabled: true, bin: '/nonexistent/codex', authMode: 'login', toolchainPaths: [], sandbox: 'native' },
      runnerPaths(r.root),
      {
        home: join(r.login, '..', '..'),
        sandboxProbe: async () => ({ ok: true, reason: 'test' }),
      },
    );
    const events = await drain(await adapter.start(shiftInput(r)));
    expect(events.at(-1)).toMatchObject({ kind: 'exit', startFailed: true });
  });
});

describe('codex adapter: sandbox state and refusals', () => {
  it('reports the sandbox from a real self-test and refuses to run without it', async () => {
    const r = rig({
      mode: { lines: OK_LINES, sandboxFail: 'bwrap: No permissions to create new namespace' },
    });
    const caps = await r.adapter.capabilities();
    expect(caps).toMatchObject({
      runtime: 'codex',
      version: '0.163.0',
      available: false,
      sandbox: 'unavailable',
      capabilities: [],
    });
    expect(caps.sandboxReason).toContain('No permissions to create new namespace');
    await expect(r.adapter.start(shiftInput(r))).rejects.toThrow(/Codex sandbox is unavailable/);
    await expect(r.adapter.startChat({ ...(chatInput(r) as object) } as ChatStartInput)).rejects.toThrow(
      /sandbox is unavailable/,
    );
    expect(r.fake.calls()).toHaveLength(0); // codex exec never ran
  });

  it('is available with an enforced sandbox and a login', async () => {
    const r = rig();
    const caps = await r.adapter.capabilities();
    expect(caps).toMatchObject({
      runtime: 'codex',
      version: '0.163.0',
      available: true,
      sandbox: 'enforced',
      auth: 'ok',
    });
    expect(caps.capabilities).toEqual(['shell', 'edit', 'web', 'skills', 'resume']);
    expect(caps.capabilities).not.toContain('mcp');
  });

  it('is unavailable on a platform without the Codex sandbox', async () => {
    const r = rig();
    const adapter = new CodexAdapter(
      { enabled: true, bin: r.fake.bin, authMode: 'login', toolchainPaths: [], sandbox: 'native' },
      runnerPaths(r.root),
      {
        platform: 'win32',
        home: join(r.login, '..', '..'),
      },
    );
    expect(await adapter.capabilities()).toMatchObject({ available: false, sandbox: 'unavailable' });
  });

  it.each([
    ['devops', { roleKey: 'devops', isDevops: true }],
    ['ceo', { roleKey: 'ceo' }],
    ['a role with no shell', { roleKey: 'analyst', permissions: { allowedTools: ['read'] } }],
    [
      'a role that writes only some paths (tester, writer)',
      { roleKey: 'writer', permissions: { writableGlobs: ['docs/**'] } },
    ],
  ])('refuses %s', async (_n, over) => {
    const r = rig();
    await expect(r.adapter.start(shiftInput(r, over as never))).rejects.toThrow(/codex_role_refused/);
    expect(r.fake.calls()).toHaveLength(0);
  });

  it('refuses the DevOps guard and the DevOps/CEO shift kinds', async () => {
    const r = rig();
    await expect(r.adapter.start(shiftInput(r, { devopsGuard: { sessionRef: 'x' } }))).rejects.toThrow(
      /codex_role_refused: DevOps needs its/,
    );
    await expect(r.adapter.start(shiftInput(r, { kind: 'ceo' }))).rejects.toThrow(/codex_role_refused/);
  });

  it('shares its role rule with the server (codexRoleProblem)', () => {
    expect(codexRoleProblem({ roleKey: 'builder', permissions: PERMS })).toBeNull();
    expect(
      codexRoleProblem({ roleKey: 'reviewer', permissions: { ...PERMS, allowedTools: ['read', 'shell'] } }),
    ).toBeNull();
    expect(codexRoleProblem({ roleKey: 'devops', permissions: PERMS })).toMatch(/worktree protection/);
    expect(codexRoleProblem({ roleKey: 'x', isDevops: true, permissions: PERMS })).not.toBeNull();
    expect(codexRoleProblem({ roleKey: 'x', permissions: { ...PERMS, allowedTools: ['read'] } })).toMatch(
      /no shell/,
    );
  });
});

function chatInput(r: Rig, over: Partial<ChatStartInput> = {}): ChatStartInput {
  return {
    chatId: 'chat1',
    message: 'What is in this repo?',
    cwd: r.cwd,
    sandbox: r.sandbox,
    agent: {
      agentId: 'ag1',
      name: 'Ada',
      roleKey: 'reviewer',
      seniority: 'senior',
      runtime: 'codex',
      model: 'gpt-6-luna',
      skills: [],
      permissions: { ...PERMS, allowedTools: ['read', 'shell'], mayCommit: false },
    },
    env: {
      HOME: r.sandbox.home,
      PATH: '/runner/bin:/usr/bin',
      AOM_SHIFT_TOKEN: 'chat-token',
      CLAUDE_CONFIG_DIR: r.sandbox.configDir,
    },
    readOnly: true,
    ...over,
  } as unknown as ChatStartInput;
}

describe('codex adapter: chats', () => {
  it('streams the reply as textstart + delta, resumes by thread id, and keeps the worktree read-only', async () => {
    const r = rig();
    const events = await drain(
      await r.adapter.startChat(chatInput(r, { resumeSessionId: '0190bbbb-1111-7222-8333-444455556666' })),
    );
    expect(events.map((e) => e.kind)).toEqual([
      'session',
      'thinking',
      'tool',
      'toolresult',
      'textstart',
      'delta',
      'progress',
      'usage',
      'final',
      'exit',
    ]);
    expect(events.find((e) => e.kind === 'delta')).toEqual({ kind: 'delta', text: 'all done' });
    const c = r.fake.calls()[0] as Recorded;
    expect(c.argv.slice(-4)).toEqual(['resume', '--', '0190bbbb-1111-7222-8333-444455556666', '-']);
    expect(c.argv).toContain('--model=gpt-6-luna');
    expect(c.stdin).toBe('What is in this repo?');
    expect(configs(c.argv).find((x) => x.startsWith('permissions.aom='))).toContain(
      '":workspace_roots" = {"." = "read"}',
    );
  });

  it.each([
    ['the CEO', { agent: { roleKey: 'ceo' } }],
    ['the DevOps engineer', { agent: { roleKey: 'devops', isDevops: true } }],
    ['the intake chat', { intake: true }],
  ])('refuses %s', async (_n, over) => {
    const r = rig();
    const base = chatInput(r);
    const input = {
      ...base,
      ...over,
      agent: { ...base.agent, ...((over as { agent?: object }).agent ?? {}) },
    } as ChatStartInput;
    await expect(r.adapter.startChat(input)).rejects.toThrow(/codex_role_refused/);
    expect(r.fake.calls()).toHaveLength(0);
  });
});

// ------------------------------------------------------------------------------------------------- pure parts

describe('codex command and profile', () => {
  const profileBase = {
    cwd: '/work/wt',
    readOnlyCwd: false,
    sandbox: {
      home: '/runner/agents/a/home',
      scratch: '/runner/agents/a/scratch',
      tmp: '/tmp/aom-abc',
      cacheRoot: '/runner/cache',
    },
    gitDirs: [],
    mayCommit: false,
    readDirs: [],
    addDirs: [],
    toolchainReadPaths: ['/opt/node'],
    aomReadPaths: ['/runner/bin'],
    codexReadPaths: ['/opt/codex'],
  };

  it('GWP-710 guard: no path that covers CODEX_HOME is writable, so a session cannot leave config, hooks or rules there', () => {
    const codexHome = codexHomeOf({ configDir: '/runner/agents/a/claude' });
    const fs = codexFilesystem(profileBase) as Record<string, string>;
    const covers = Object.entries(fs).filter(
      ([p]) => p.startsWith('/') && (codexHome === p || codexHome.startsWith(`${p.replace(/\/\*\*$/, '')}/`)),
    );
    expect(covers.filter(([, a]) => a === 'write')).toEqual([]);
    // and neither the profile nor anything it names marks a project as trusted (the project layers stay disabled)
    expect(JSON.stringify(codexPermissions(profileBase))).not.toMatch(/trust_level|"projects"/);
  });

  it('grants a deny-by-default filesystem: the private home, the worktree, named read-only folders, nothing else', () => {
    const fs = codexFilesystem({ ...profileBase, addDirs: ['/vault/proj'], readDirs: ['/refs/repo'] });
    expect(fs[':minimal']).toBe('read');
    expect(fs['/runner/agents/a/home']).toBe('write');
    expect(fs['/runner/agents/a/scratch']).toBe('write');
    expect(fs['/tmp/aom-abc']).toBe('write');
    expect(fs['/runner/cache']).toBe('write');
    expect(fs['/opt/node']).toBe('read');
    expect(fs['/runner/bin']).toBe('read');
    expect(fs['/opt/codex']).toBe('read');
    expect(fs['/vault/proj']).toBe('read');
    expect(fs['/refs/repo']).toBe('read');
    // reference repositories keep their secret files unreadable
    expect(fs['/refs/repo/**/.env']).toBe('deny');
    expect(fs['/refs/repo/**/id_rsa*']).toBe('deny');
    // nothing grants the runner's data dir, the owner's home or this agent's Codex home
    const granted = Object.keys(fs).join('\n');
    expect(granted).not.toMatch(/codex'|\/codex$|config\.json|secrets|\.ssh|\.codex/);
  });

  it('opens the git metadata of a worktree for committing only: admin dir, objects, refs, logs', () => {
    const repo = tmp('aom-codex-repo-');
    const common = join(repo, '.git');
    mkdirSync(join(common, 'worktrees', 'card'), { recursive: true });
    const wt = tmp('aom-codex-wt-');
    writeFileSync(join(wt, '.git'), `gitdir: ${join(common, 'worktrees', 'card')}\n`);
    const commit = codexFilesystem({ ...profileBase, cwd: wt, gitDirs: [common], mayCommit: true });
    expect(commit[common]).toBe('read');
    for (const p of [
      join(common, 'worktrees', 'card'),
      join(common, 'objects'),
      join(common, 'refs'),
      join(common, 'logs'),
    ])
      expect(commit[p]).toBe('write');
    expect(commit[join(common, 'config')]).toBeUndefined();
    expect(commit[join(common, 'hooks')]).toBeUndefined();
    const readOnly = codexFilesystem({ ...profileBase, cwd: wt, gitDirs: [common], mayCommit: false });
    expect(Object.entries(readOnly).filter(([k, v]) => k.startsWith(common) && v === 'write')).toEqual([]);
  });

  it('keeps the same git paths read-only as the harness box: .git file, commondir, gitdir, config, config.worktree, hooks', () => {
    const repo = tmp('aom-codex-repo-');
    const common = join(repo, '.git');
    const admin = join(common, 'worktrees', 'card');
    mkdirSync(join(admin, 'hooks'), { recursive: true });
    for (const f of ['commondir', 'gitdir', 'config', 'config.worktree'])
      writeFileSync(join(admin, f), 'x\n');
    const wt = tmp('aom-codex-wt-');
    writeFileSync(join(wt, '.git'), `gitdir: ${admin}\n`);
    const fs = codexFilesystem({ ...profileBase, cwd: wt, gitDirs: [common], mayCommit: true });
    // the admin dir stays writable for committing, the entries inside it do not
    expect(fs[admin]).toBe('write');
    const expected = protectedGitPaths(wt);
    expect(expected).toContain(join(wt, '.git'));
    expect(expected).toHaveLength(6);
    for (const p of expected) expect(fs[p], p).toBe('read');
    for (const f of ['commondir', 'gitdir', 'config', 'config.worktree', 'hooks'])
      expect(fs[join(admin, f)], f).toBe('read');
  });

  it('a read-only working folder is read-only, scratch included when it is the working folder', () => {
    const p = codexPermissions({ ...profileBase, readOnlyCwd: true, cwd: '/runner/agents/a/scratch' }) as {
      filesystem: Record<string, unknown>;
      network: { enabled: boolean };
    };
    expect(p.filesystem[':workspace_roots']).toEqual({ '.': 'read' });
    expect(p.filesystem['/runner/agents/a/scratch']).toBeUndefined();
    expect(p.network).toEqual({ enabled: false });
    const q = codexPermissions({ ...profileBase, readOnlyCwd: true }) as {
      filesystem: Record<string, unknown>;
    };
    expect(q.filesystem['/runner/agents/a/scratch']).toBe('write'); // a reviewer still writes its notes
  });

  it('writes TOML the way codex parses -c values', () => {
    expect(tomlValue({ a: 'x"y', b: [1, true], 'c d': { e: false } })).toBe(
      '{"a" = "x\\"y", "b" = [1, true], "c d" = {"e" = false}}',
    );
  });

  it('turns the role patterns into execpolicy rules, aom allowed outside the sandbox', () => {
    const rules = codexRules(
      { deniedShellPatterns: ['git push*', 'git rebase*', 'rm -rf /*', 'sudo *', 'git fetch*'] },
      'reviewer',
    );
    expect(rules).toContain('prefix_rule(pattern=["aom"], decision="allow")');
    for (const w of [
      ['git', 'push'],
      ['git', 'rebase'],
      ['git', 'checkout'],
      ['sudo'],
      ['git', 'fetch'],
      ['git', 'reset', '--hard'],
      ['git', 'stash', 'drop'],
    ])
      expect(rules).toContain(`pattern=${JSON.stringify(w)}, decision="forbidden"`);
    expect(rules).not.toContain('/*'); // not expressible as a prefix
    // a builder may move its own branch
    expect(codexRules({ deniedShellPatterns: [] }, 'builder')).not.toContain('"checkout"');
  });

  it('builds the exact command (pure)', () => {
    const cmd = buildCodexCommand(
      {
        prompt: 'P',
        cwd: '/work/wt',
        model: 'gpt-6-sol',
        effort: 'bogus',
        shellEnv: { PATH: '/p', AOM_SHIFT_TOKEN: 't' },
        profile: profileBase,
        web: true,
        codexHome: '/runner/agents/a/codex',
      },
      { enabled: true, bin: '/usr/bin/codex', authMode: 'login', toolchainPaths: [] },
      { PATH: '/usr/bin', HOME: '/home/owner', GH_TOKEN: 'x' },
    );
    expect(cmd.bin).toBe('/usr/bin/codex');
    expect(cmd.args.slice(0, 4)).toEqual(['exec', '--json', '--skip-git-repo-check', '--strict-config']);
    expect(cmd.args.at(-1)).toBe('-');
    expect(configs(cmd.args)).toContain('web_search="live"');
    expect(configs(cmd.args).some((x) => x.startsWith('model_reasoning_effort'))).toBe(false); // unknown effort is dropped
    expect(cmd.stdin).toBe('P');
    expect(cmd.env).toEqual({ PATH: '/p', AOM_SHIFT_TOKEN: 't', CODEX_HOME: '/runner/agents/a/codex' });
  });
});

describe('codex stream parser', () => {
  it('reads the events of codex-cli 0.163.0, as recorded from a real run', () => {
    const p = new CodexStreamParser({ model: 'gpt-6-sol' });
    const lines = [
      '{"type":"thread.started","thread_id":"01a166aa-c955-7242-8bbe-de9be3f4f8f3"}',
      '{"type":"turn.started"}',
      '{"type":"error","message":"Reconnecting... 2/5 (unexpected status 200 OK)"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Falling back from WebSockets to HTTPS transport."}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"hello from mock"}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"cache_write_input_tokens":0,"output_tokens":10,"reasoning_output_tokens":2}}',
    ];
    const ev = lines.flatMap((l) => p.parseLine(l));
    expect(ev.map((e) => e.kind)).toEqual(['session', 'progress', 'usage', 'final']);
    expect(p.resultError).toBeUndefined(); // retries and non-fatal items are not failures
    expect(p.authFailure).toBe(false);
    expect(p.usage()).toEqual({
      inputTokens: 60,
      outputTokens: 10,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
      model: 'codex:gpt-6-sol',
    });
    expect(p.contextTokens()).toBe(100);
  });

  it('maps file changes, web searches and declined commands; ignores noise', () => {
    const p = new CodexStreamParser();
    const ev = [
      'not json',
      '[]',
      j({
        type: 'item.completed',
        item: {
          id: 'f1',
          type: 'file_change',
          status: 'completed',
          changes: [
            { path: 'a.ts', kind: 'update' },
            { path: 'b.ts', kind: 'add' },
          ],
        },
      }),
      j({ type: 'item.completed', item: { id: 'w1', type: 'web_search', query: 'token=abc12345678 docs' } }),
      j({
        type: 'item.completed',
        item: {
          id: 'c1',
          type: 'command_execution',
          command: 'rm x',
          aggregated_output: '',
          exit_code: null,
          status: 'declined',
        },
      }),
      j({
        type: 'item.completed',
        item: {
          id: 'c2',
          type: 'command_execution',
          command: 'false',
          aggregated_output: 'no',
          exit_code: 1,
          status: 'failed',
        },
      }),
      j({ type: 'item.completed', item: { id: 't', type: 'todo_list', items: [] } }),
    ].flatMap((l) => p.parseLine(l));
    expect(ev).toEqual([
      { kind: 'tool', name: 'Edit', summary: 'a.ts, b.ts', id: 'f1' },
      { kind: 'toolresult', id: 'f1', bytes: 0 },
      { kind: 'tool', name: 'WebSearch', summary: 'token=*** docs', id: 'w1' },
      { kind: 'toolresult', id: 'w1', bytes: 0 },
      { kind: 'tool', name: 'Bash', summary: 'rm x', id: 'c1' },
      { kind: 'toolresult', id: 'c1', bytes: 0, isError: true, refused: true },
      { kind: 'tool', name: 'Bash', summary: 'false', id: 'c2' },
      { kind: 'toolresult', id: 'c2', bytes: 2, isError: true },
    ]);
  });

  it('adds the usage of every turn and recognises login and limit texts', () => {
    const p = new CodexStreamParser({ model: 'm' });
    for (let i = 0; i < 2; i++)
      p.parseLine(
        j({
          type: 'turn.completed',
          usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 },
        }),
      );
    expect(p.usage()).toMatchObject({ inputTokens: 20, outputTokens: 10 });
    expect(isCodexAuthFailureText('unexpected status 401 Unauthorized')).toBe(true);
    expect(
      isCodexAuthFailureText(
        'Your access token could not be refreshed because your refresh token was already used',
      ),
    ).toBe(true);
    expect(isCodexAuthFailureText('the model is overloaded')).toBe(false);
    expect(codexUsageLimit('The model is overloaded')).toBeUndefined();
    const now = new Date('2026-10-23T10:00:00Z');
    expect(
      codexUsageLimit("You've hit your usage limit. Try again in 3 hours.", now)?.until.toISOString(),
    ).toBe('2026-10-23T13:00:00.000Z');
    expect(codexUsageLimit("You've hit your usage limit.", now)).toMatchObject({ parsed: false });
  });
});

describe('codex cost', () => {
  it('prices a listed Codex model by tokens, never as a Claude model; an unlisted one is cost unknown', () => {
    for (const m of ['codex:gpt-6-sol', 'gpt-6-sol', 'gpt-6.1-sol', 'codex:gpt-6-astra']) {
      expect(isCostUnknown(m)).toBe(false);
      expect(costUsdMicros(m, { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeGreaterThanOrEqual(
        12_000_000,
      );
    }
    expect(isCostUnknown('codex:some-new-model')).toBe(true);
    expect(costUsdMicros('codex:some-new-model', { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(
      0,
    );
    expect(isCostUnknown('sonnet')).toBe(false);
  });
});

describe('codex registration', () => {
  const cfg = (codex?: object) =>
    RunnerConfigSchema.parse({
      serverUrl: 'http://x',
      workstationId: 'w',
      runnerToken: 't',
      runtimes: { ...(codex ? { codex } : {}) },
    });
  const paths = runnerPaths(tmp('aom-codex-reg-'));

  it('registers `codex` only when the binary exists', () => {
    const fake = fakeCodex();
    // (vitest counts as a blocked environment: only an explicit bin is looked at)
    expect([...buildAdapters(cfg({ bin: fake.bin }), paths).keys()]).toContain('codex');
    expect([...buildAdapters(cfg({ bin: join(fake.dir, 'missing') }), paths).keys()]).not.toContain('codex');
    expect([...buildAdapters(cfg(), paths).keys()]).not.toContain('codex');
    expect([...buildAdapters(cfg({ bin: fake.bin, enabled: false }), paths).keys()]).not.toContain('codex');
    expect([...buildAdapters(makeConfig('http://x'), paths).keys()]).toEqual(['claude-code', 'mock']);
  });

  it('finds the binary on PATH outside tests, and on no platform without the sandbox', () => {
    const fake = fakeCodex();
    expect(detectCodex(undefined, { pathVar: `/nowhere:${fake.dir}`, platform: 'linux' })).toBe(fake.bin);
    expect(detectCodex(undefined, { pathVar: `/nowhere:${fake.dir}`, platform: 'darwin' })).toBe(fake.bin);
    expect(detectCodex(undefined, { pathVar: '/nowhere', platform: 'linux' })).toBeUndefined();
    expect(detectCodex(undefined, { pathVar: fake.dir, platform: 'win32' })).toBeUndefined();
    expect(
      detectCodex({ enabled: false } as never, { pathVar: fake.dir, platform: 'linux' }),
    ).toBeUndefined();
    expect(detectCodex(undefined, { pathVar: fake.dir, platform: 'linux', blocked: true })).toBeUndefined();
    expect(detectCodex({ enabled: true, bin: fake.bin } as never, { platform: 'linux', blocked: true })).toBe(
      fake.bin,
    );
  });

  it('is listed in the runner report like the other runtimes', async () => {
    const fake = fakeCodex();
    const adapters = buildAdapters(cfg({ bin: fake.bin }), paths);
    const caps = await adapters.get('codex')?.capabilities();
    expect(caps?.runtime).toBe('codex');
    expect(caps?.version).toBe('0.163.0');
    expect(readdirSync(fake.dir)).toContain('codex');
  });
});

// ------------------------------------------------------------------------------------------------- the harness sandbox (R3c)

describe('codex in the runner harness sandbox: the command', () => {
  const input = (over: Record<string, unknown> = {}) => ({
    prompt: 'Work card ABC-1',
    cwd: '/work/wt',
    model: 'gpt-6-sol',
    shellEnv: {
      PATH: '/runner/bin:/usr/bin',
      HOME: '/agent/home',
      AOM_SHIFT_TOKEN: 't',
      HTTPS_PROXY: 'http://127.0.0.1:3128',
    },
    web: false,
    codexHome: '/agent/codex',
    auth: 'login' as const,
    bridgePort: 3128,
    ...over,
  });
  const cfg = { bin: '/usr/bin/codex' };
  const configs = (args: string[]): string[] => args.flatMap((a, i) => (args[i - 1] === '-c' ? [a] : []));

  it('switches Codex’s own sandbox off, with no permission profile: the runner’s bubblewrap is the boundary', () => {
    const cmd = buildCodexHarnessCommand(input(), cfg, { PATH: '/usr/bin' });
    const c = configs(cmd.args);
    expect(c).toContain('sandbox_mode="danger-full-access"');
    expect(c).toContain('approval_policy="never"');
    expect(c.some((x) => x.startsWith('permissions.aom') || x.startsWith('default_permissions'))).toBe(false);
    expect(cmd.args.slice(0, 3)).toEqual(['exec', '--json', '--skip-git-repo-check']);
    expect(cmd.args).toContain('--strict-config');
    // the prompt is on stdin, never in argv
    expect(cmd.args.at(-1)).toBe('-');
    expect(cmd.args.join(' ')).not.toContain('Work card');
    expect(cmd.stdin).toBe('Work card ABC-1');
    expect(cmd.env.CODEX_HOME).toBe('/agent/codex');
    // the shell gets the session's variables (the proxy's among them), not the codex process's
    const shell = c.find((x) => x.startsWith('shell_environment_policy')) ?? '';
    expect(shell).toContain('"inherit" = "none"');
    expect(shell).toContain('HTTPS_PROXY');
    expect(shell).not.toContain('CODEX_');
  });

  it('login mode keeps the owner’s own login method and has no key; key mode points Codex at the proxy with a dummy key', () => {
    const login = buildCodexHarnessCommand(input(), cfg, { PATH: '/usr/bin' });
    expect(configs(login.args).some((x) => x.startsWith('forced_login_method'))).toBe(false);
    expect(configs(login.args).some((x) => x.startsWith('openai_base_url'))).toBe(false);
    expect(login.env.CODEX_API_KEY).toBeUndefined();
    const key = buildCodexHarnessCommand(input({ auth: 'key' }), cfg, { PATH: '/usr/bin' });
    expect(configs(key.args)).toContain('forced_login_method="api"');
    expect(configs(key.args)).toContain('openai_base_url="http://127.0.0.1:3128/openai/v1"');
    expect(key.env.CODEX_API_KEY).toBe('aom-key-is-added-by-the-runner');
    expect(JSON.stringify(key)).not.toMatch(/sk-/);
  });

  it('resumes only a thread id (a UUID), passes web search and a known effort, and drops an unknown one', () => {
    const id = '0190bbbb-1111-7222-8333-444455556666';
    const resumed = buildCodexHarnessCommand(input({ resumeSessionId: id, web: true, effort: 'high' }), cfg);
    expect(resumed.args.slice(-4)).toEqual(['resume', '--', id, '-']);
    expect(configs(resumed.args)).toContain('web_search="live"');
    expect(configs(resumed.args)).toContain('model_reasoning_effort="high"');
    const bad = buildCodexHarnessCommand(input({ resumeSessionId: '--oops', effort: 'bogus' }), cfg);
    expect(bad.args.slice(-2)).toEqual(['--', '-']);
    expect(configs(bad.args).some((x) => x.startsWith('model_reasoning_effort'))).toBe(false);
  });

  it('GWP-654: sets no notify command, whatever a config file says, in login, key and resumed starts', () => {
    const id = '0190bbbb-1111-7222-8333-444455556666';
    for (const over of [{}, { auth: 'key' }, { resumeSessionId: id }]) {
      const cmd = buildCodexHarnessCommand(input(over), cfg, { PATH: '/usr/bin' });
      expect(configs(cmd.args)).toContain('notify=[]');
      expect(cmd.args).toContain('--strict-config');
    }
  });

  it('writes the execpolicy rules without the "run aom outside the sandbox" exception, keeping the denied prefixes', () => {
    const native = codexRules(PERMS, 'builder');
    expect(native).toContain('prefix_rule(pattern=["aom"], decision="allow")');
    const harness = codexRules(PERMS, 'builder', true);
    expect(harness).not.toContain('decision="allow"');
    expect(harness).toContain('pattern=["git","push"], decision="forbidden"');
  });
});

describe('codex in the runner harness sandbox: the adapter', () => {
  /** Starts the fake binary directly (no bubblewrap in a unit test) and records what the adapter asked of the sandbox. */
  function harnessRig(
    opts: { authMode?: 'login' | 'api_key'; apiKey?: string; noLogin?: boolean; probeOk?: boolean } = {},
  ) {
    const launches: HarnessLaunch[] = [];
    const warnings: string[] = [];
    const r = rig({
      sandbox: 'harness',
      ...(opts.authMode ? { authMode: opts.authMode } : {}),
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.noLogin ? { noLogin: true } : {}),
      host: {
        warn: (m: string) => warnings.push(m),
        harnessProbe: () =>
          opts.probeOk === false
            ? { ok: false, reason: 'bwrap not installed: apt install bubblewrap socat' }
            : { ok: true, reason: 'runner-managed bubblewrap with an egress proxy' },
        launch: async (l) => {
          launches.push(l);
          return {
            command: { bin: l.cmd.bin, args: l.cmd.args, env: l.cmd.env },
            proxy: { close: async () => undefined, denied: () => [], asked: () => [] },
            cleanup: async () => undefined,
          };
        },
      },
    });
    return { ...r, launches, warnings };
  }

  it('is the default on Linux and Codex’s own profile elsewhere, and can be forced', async () => {
    const mk = (platform: NodeJS.Platform, sandbox?: 'native' | 'harness' | 'auto') =>
      new CodexAdapter(
        {
          enabled: true,
          bin: '/x/codex',
          authMode: 'login',
          toolchainPaths: [],
          ...(sandbox ? { sandbox } : {}),
        },
        undefined,
        { platform },
      ).sandboxKind();
    expect(mk('linux')).toBe('harness');
    expect(mk('darwin')).toBe('native');
    expect(mk('linux', 'native')).toBe('native');
    expect(mk('darwin', 'harness')).toBe('harness');
  });

  it('runs a shift in the harness: domain allow-list of the login, writable Codex home, hidden login, replaced shell, aom socket', async () => {
    const r = harnessRig();
    const events = await drain(await r.adapter.start(shiftInput(r)));
    expect(events.at(-1)).toMatchObject({ kind: 'exit', code: 0 });
    const l = r.launches[0] as HarnessLaunch;
    expect(l.cliHosts).toEqual(expect.arrayContaining(['chatgpt.com', 'auth.openai.com', 'api.openai.com']));
    expect(l.routes).toBeUndefined();
    // the session's own folder is a bind of its own inside the Codex home: the same access, but a mount point
    expect(l.sandbox.writable).toEqual([codexHomeOf(r.sandbox), l.cmd.env.CODEX_HOME]);
    expect(l.sandbox.readOnlyCwd).toBe(false);
    expect(l.sandbox.mayCommit).toBe(true);
    expect(l.hiddenFromShell?.[0]).toBe(join(codexHomeOf(r.sandbox), 'auth.json'));
    // the session's own link to it is hidden as well
    expect(l.hiddenFromShell?.[1]).toMatch(/[\\/]codex[\\/]aom-sessions[\\/][^\\/]+[\\/]auth\.json$/);
    expect(l.unsetForShell).toEqual(expect.arrayContaining(['CODEX_API_KEY', 'CODEX_HOME']));
    expect(l.replaceShell).toBe(true);
    // the install of the binary is readable in the box; the runner's token and the owner's home are not offered
    expect(l.sandbox.readonly.some((p) => p === r.fake.dir)).toBe(true);
    expect(JSON.stringify(l.sandbox)).not.toContain('runner-secret');
    // the codex process still gets its login copy, the agent’s skills and rules (no aom exception)
    const call = r.fake.calls()[0] as Recorded;
    expect(call.authJson).toContain('user-token');
    expect(call.skills).toEqual([]);
    expect(call.rules).not.toContain('decision="allow"');
    expect(call.rules).toContain('forbidden');
    expect(call.argv).toContain('sandbox_mode="danger-full-access"');
  });

  it("GWP-658: a card shift's box masks the other vault projects and the vault's .git; without scopedVaults nothing", async () => {
    const r = harnessRig();
    const vault = tmp();
    for (const d of ['projects/a', 'projects/b', '.git']) mkdirSync(join(vault, d), { recursive: true });
    const scopedVaults = [{ dir: vault, keep: join(vault, 'projects', 'a') }];
    await drain(await r.adapter.start(shiftInput(r, { readDirs: [vault], scopedVaults })));
    const l = r.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.scopedVaults).toEqual(scopedVaults);
    const mounts = harnessMounts(l.sandbox);
    expect(mounts).toContainEqual({ kind: 'tmpfs', dest: join(vault, 'projects', 'b') });
    expect(mounts).toContainEqual({ kind: 'tmpfs', dest: join(vault, '.git') });
    await drain(await r.adapter.start(shiftInput(r, { readDirs: [vault] })));
    expect('scopedVaults' in (r.launches.at(-1) as HarnessLaunch).sandbox).toBe(false);
  });

  it('api key mode: the key lives in the proxy route, never in the process environment, argv, or the box', async () => {
    const r = harnessRig({ authMode: 'api_key', apiKey: 'sk-config-key-9999' });
    const events = await drain(await r.adapter.start(shiftInput(r)));
    expect(events.at(-1)).toMatchObject({ kind: 'exit', code: 0 });
    const l = r.launches[0] as HarnessLaunch;
    expect(l.cliHosts).toEqual(['api.openai.com']);
    expect(l.routes).toEqual([
      {
        prefix: '/openai',
        upstream: 'https://api.openai.com',
        headers: { authorization: 'Bearer sk-config-key-9999' },
      },
    ]);
    expect(l.hiddenFromShell).toEqual([]);
    const seen = JSON.stringify({ args: l.cmd.args, env: l.cmd.env, sandbox: l.sandbox });
    expect(seen).not.toContain('sk-config-key-9999');
    const call = r.fake.calls()[0] as Recorded;
    expect(call.env.CODEX_API_KEY).toBe('aom-key-is-added-by-the-runner');
    expect(call.authJson).toBeNull();
    // the usage is attributed to the key (the organization cap counts it)
    const usage = events.find((e) => e.kind === 'usage') as { usage: Record<string, unknown> };
    expect(usage.usage).toMatchObject({
      keySource: 'workstation',
      keyProvider: 'openai',
      model: 'codex:gpt-6-sol',
    });
  });

  it('never picks an organization key for a run that names no organization (finding 13)', async () => {
    const root = tmp('aom-codex-org-');
    const keys = new RunnerKeys(join(root, 'secrets', 'runner-key.pem'));
    const store = new ProviderStore({ file: join(root, 'secrets', 'providers.json'), keys });
    const ORG_A = '11111111-1111-4111-8111-111111111111';
    expect(
      store.set({
        provider: 'openai',
        keyId: keys.publicKey.keyId,
        source: 'org',
        orgId: ORG_A,
        generation: 1,
        ciphertext: await sealOrg(keys, ORG_A, 'openai', 'sk-org-codex-key-1234'),
        models: [],
      }).stored,
    ).toBe(true);
    const adapter = new CodexAdapter(
      { enabled: true, bin: 'codex', authMode: 'api_key', toolchainPaths: [], sandbox: 'harness' },
      undefined,
      { store },
    );
    expect(adapter.authSelection(ORG_A)).toMatchObject({
      via: 'key',
      source: 'org',
      apiKey: 'sk-org-codex-key-1234',
    });
    expect(adapter.authSelection()).toMatchObject({ via: 'none' });
    expect(adapter.authSelection('22222222-2222-4222-8222-222222222222')).toMatchObject({ via: 'none' });
  });

  describe('GWP-657: every model answer of a session that may only run aom passes the exec gate', () => {
    const configsOf = (args: string[]): string[] => args.filter((_, i) => args[i - 1] === '-c');
    const AOM_ONLY_KEYS = ['features.multi_agent=false', 'features.sleep_tool=false', 'features.goals=false'];

    it('key auth: a gated /v1/responses route, a plain /compact route and the plain fallback; feature keys and the note', async () => {
      const r = harnessRig({ authMode: 'api_key', apiKey: 'sk-config-key-9999' });
      await drain(await r.adapter.startChat(chatInput(r, { instructionsMarkdown: '# Chat\n' })));
      await drain(
        await r.adapter.start(
          shiftInput(r, { roleKey: 'analyst', permissions: { ...PERMS, allowedTools: ['read'] } }),
        ),
      );
      for (const [i, l] of r.launches.entries()) {
        expect(l.aomOnlyShell).toBe(true);
        const routes = l.routes ?? [];
        expect(routes.map((x) => x.prefix)).toEqual([
          '/openai',
          '/openai/v1/responses',
          '/openai/v1/responses/compact',
        ]);
        const [plain, gated, compact] = routes as [EgressRoute, EgressRoute, EgressRoute];
        expect(plain.requestFilter).toBeUndefined();
        expect(plain.responseGate).toBeUndefined();
        expect(typeof gated.requestFilter).toBe('function');
        expect(typeof gated.responseGate).toBe('function');
        expect(gated.allowQuery).toEqual(['']);
        expect(compact.requestFilter).toBeUndefined();
        expect(compact.responseGate).toBeUndefined();
        // the proxy strips the whole prefix: the path after `/openai` is part of each longer route's upstream
        expect(routes.map((x) => x.upstream)).toEqual([
          'https://api.openai.com',
          'https://api.openai.com/v1/responses',
          'https://api.openai.com/v1/responses/compact',
        ]);
        for (const x of routes) expect(x.headers).toEqual({ authorization: 'Bearer sk-config-key-9999' });
        // the gate is in aom-only mode: a refused call is rewritten, the answer goes on
        const g = gated.responseGate?.(200, {}, { tools: [] }) as ReturnType<typeof codexResponseGate>;
        const script = 'await tools.exec_command({cmd: "id", shell: "/usr/bin/python3"});';
        const item = { type: 'custom_tool_call', name: 'exec', call_id: 'c1', id: 'ctc_1', input: script };
        const sse = `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item })}\n\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item })}\n\n`;
        const out = g.write(Buffer.from(sse));
        expect('forward' in out && Buffer.concat(out.forward).toString()).toContain('may only run aom');
        expect(configsOf(l.cmd.args)).toEqual(expect.arrayContaining(AOM_ONLY_KEYS));
        expect(configsOf(l.cmd.args).some((c) => c.startsWith('features.enable_request_compression'))).toBe(
          false,
        );
        const call = r.fake.calls()[i] as Recorded;
        expect(call.agentsMd?.endsWith(CODEX_AOM_ONLY_FORM_NOTE)).toBe(true);
      }
      expect(r.warnings.join('\n')).toContain('codex aom-only gate: refused c1');
    });

    it('login auth (ChatGPT): the gated /codex-login routes to the ChatGPT backend, credential read from auth.json per request', async () => {
      const r = harnessRig();
      await drain(await r.adapter.startChat(chatInput(r)));
      const l = r.launches[0] as HarnessLaunch;
      const routes = l.routes ?? [];
      expect(routes.map((x) => x.prefix)).toEqual([
        '/codex-login',
        '/codex-login/responses',
        '/codex-login/responses/compact',
      ]);
      expect(routes.map((x) => x.upstream)).toEqual([
        'https://chatgpt.com/backend-api/codex',
        'https://chatgpt.com/backend-api/codex/responses',
        'https://chatgpt.com/backend-api/codex/responses/compact',
      ]);
      const [, gated] = routes as [EgressRoute, EgressRoute];
      expect(typeof gated.responseGate).toBe('function');
      expect(await gated.dynamicHeaders?.()).toEqual({ authorization: 'Bearer user-token' });
      const cfgs = configsOf(l.cmd.args);
      expect(cfgs.find((c) => c.startsWith('openai_base_url='))).toMatch(
        /^openai_base_url="http:\/\/127\.0\.0\.1:\d+\/codex-login"$/,
      );
      expect(cfgs).toContain('features.enable_request_compression=false');
      expect(cfgs).toEqual(expect.arrayContaining(AOM_ONLY_KEYS));
      expect(cfgs.some((c) => c.startsWith('forced_login_method'))).toBe(false);
      // the hosts Codex refreshes its token on stay
      expect(l.cliHosts).toEqual(
        expect.arrayContaining(['chatgpt.com', 'auth.openai.com', 'api.openai.com']),
      );
      // a refreshed token is used on the next request
      writeFileSync(
        join(codexHomeOf(r.sandbox), 'auth.json'),
        JSON.stringify({ tokens: { access_token: 'user-token-2' } }),
      );
      expect(await gated.dynamicHeaders?.()).toEqual({ authorization: 'Bearer user-token-2' });
      // a login that can no longer be read is a credential error (502), never an unauthenticated call
      writeFileSync(join(codexHomeOf(r.sandbox), 'auth.json'), 'not json');
      await expect(async () => gated.dynamicHeaders?.()).rejects.toBeInstanceOf(RouteCredentialError);
    });

    it('login auth: an API key stored by codex login goes to the API; an unreadable login refuses the start', () => {
      const dir = tmp('aom-codex-login-up-');
      const f = join(dir, 'auth.json');
      writeFileSync(f, JSON.stringify({ OPENAI_API_KEY: 'sk-stored' }));
      expect(codexLoginUpstream(f)).toEqual({ upstream: 'https://api.openai.com/v1', token: 'sk-stored' });
      writeFileSync(f, JSON.stringify({ tokens: { access_token: 'tok' } }));
      expect(codexLoginUpstream(f)).toEqual({
        upstream: 'https://chatgpt.com/backend-api/codex',
        token: 'tok',
      });
      expect(codexLoginUpstream(f, 'http://127.0.0.1:9')).toEqual({
        upstream: 'http://127.0.0.1:9',
        token: 'tok',
      });
      writeFileSync(f, JSON.stringify({ tokens: {} }));
      expect(codexLoginUpstream(f)).toMatchObject({
        refuse: expect.stringContaining('cannot check its commands'),
      });
      expect(codexLoginUpstream(join(dir, 'missing.json'))).toMatchObject({ refuse: expect.any(String) });
    });

    it('login auth with an unreadable login: the aom-only session does not start', async () => {
      const r = harnessRig();
      const orig = r.adapter as unknown as { prepareLogin: (...a: unknown[]) => Promise<void> };
      const prep = orig.prepareLogin.bind(r.adapter);
      orig.prepareLogin = async (...a: unknown[]) => {
        await prep(...a);
        writeFileSync(join(codexHomeOf(r.sandbox), 'auth.json'), '{}');
      };
      await expect(r.adapter.startChat(chatInput(r))).rejects.toThrow(
        /codex_role_refused: the login of this Codex/,
      );
      expect(r.launches).toHaveLength(0);
    });

    it('a full-shell session is unchanged: no gate, no new key, no note (AC6 regression)', async () => {
      const k = harnessRig({ authMode: 'api_key', apiKey: 'sk-config-key-9999' });
      await drain(await k.adapter.start(shiftInput(k)));
      const kl = k.launches[0] as HarnessLaunch;
      expect(kl.aomOnlyShell).toBeUndefined();
      expect(kl.routes).toEqual([
        {
          prefix: '/openai',
          upstream: 'https://api.openai.com',
          headers: { authorization: 'Bearer sk-config-key-9999' },
        },
      ]);
      const l = harnessRig();
      await drain(await l.adapter.start(shiftInput(l)));
      const ll = l.launches[0] as HarnessLaunch;
      expect(ll.routes).toBeUndefined();
      for (const launch of [kl, ll]) {
        const cfgs = configsOf(launch.cmd.args);
        for (const key of [...AOM_ONLY_KEYS, 'features.enable_request_compression=false'])
          expect(cfgs).not.toContain(key);
      }
      expect(configsOf(ll.cmd.args).some((c) => c.startsWith('openai_base_url'))).toBe(false);
      for (const c of [...k.fake.calls(), ...l.fake.calls()] as Recorded[])
        expect(c.agentsMd ?? '').not.toContain('Commands in this session');
    });
  });

  it('chats run with a read-only working folder and cannot commit', async () => {
    const r = harnessRig();
    const events = await drain(await r.adapter.startChat(chatInput(r)));
    expect(events.at(-1)).toMatchObject({ kind: 'exit', code: 0 });
    const l = r.launches[0] as HarnessLaunch;
    expect(l.sandbox.readOnlyCwd).toBe(true);
    expect(l.sandbox.mayCommit).toBe(false);
  });

  it('reports the harness sandbox in the capabilities, and refuses every session when it does not start', async () => {
    const down = harnessRig({ probeOk: false });
    const caps = await down.adapter.capabilities();
    expect(caps).toMatchObject({ available: false, sandbox: 'unavailable', capabilities: [] });
    expect(caps.sandboxReason).toContain('bwrap not installed');
    await expect(down.adapter.start(shiftInput(down))).rejects.toThrow(/Codex sandbox is unavailable/);
    await expect(down.adapter.start(shiftInput(down))).rejects.toMatchObject({
      code: START_FAILURE.privateSpace,
    });
    expect(down.fake.calls()).toHaveLength(0);
    const up = harnessRig();
    expect(await up.adapter.capabilities()).toMatchObject({
      available: true,
      sandbox: 'enforced',
      sandboxReason: 'runner-managed bubblewrap with an egress proxy',
    });
  });

  it('refuses with the reason when nobody is signed in and there is no key', async () => {
    const r = harnessRig({ noLogin: true });
    await expect(r.adapter.start(shiftInput(r))).rejects.toThrow(/not signed in/);
    await expect(r.adapter.start(shiftInput(r))).rejects.toMatchObject({ code: START_FAILURE.signIn });
    const k = harnessRig({ authMode: 'api_key' });
    await expect(k.adapter.start(shiftInput(k))).rejects.toThrow(/no API key/);
    await expect(k.adapter.start(shiftInput(k))).rejects.toMatchObject({ code: START_FAILURE.apiKey });
  });

  it('keeps the role refusals (DevOps, CEO), runs the tester; a role without a shell now runs, in an aom-only shell (Q68)', async () => {
    const r = harnessRig();
    await expect(r.adapter.start(shiftInput(r, { roleKey: 'ceo' }))).rejects.toThrow(/codex_role_refused/);
    expect(r.launches).toHaveLength(0);
    // no shell tool: it runs, and its box's shell runs only aom
    await drain(
      await r.adapter.start(
        shiftInput(r, { roleKey: 'analyst', permissions: { ...PERMS, allowedTools: ['read'] } }),
      ),
    );
    expect((r.launches[0] as HarnessLaunch).aomOnlyShell).toBe(true);
    // a role with a shell keeps a full one
    await drain(await r.adapter.start(shiftInput(r)));
    expect((r.launches[1] as HarnessLaunch).aomOnlyShell).toBeUndefined();
    // the tester runs too: its browser is the runner's (aom browser)
    await drain(
      await r.adapter.start(shiftInput(r, { roleKey: 'tester', permissions: { ...PERMS, browser: true } })),
    );
    expect(r.launches).toHaveLength(3);
  });

  it('GWP-638: an aom-only session gives Codex and its shells no startup variable; a role with a shell keeps BASH_ENV', async () => {
    const hostile = {
      BASH_ENV: '/h/bashenv.sh',
      ENV: '/h/env.sh',
      SHELLOPTS: 'xtrace',
      BASHOPTS: 'extglob',
      'BASH_FUNC_aom%%': '() { :; }',
    };
    const policyOf = (l: HarnessLaunch) =>
      l.cmd.args.find((x) => x.startsWith('shell_environment_policy')) ?? '';
    const r = harnessRig();
    const base = shiftInput(r);
    // a role without a shell, and a chat
    await drain(
      await r.adapter.start(
        shiftInput(r, {
          roleKey: 'analyst',
          permissions: { ...PERMS, allowedTools: ['read'] },
          env: { ...base.env, ...hostile },
        }),
      ),
    );
    const chatBase = chatInput(r);
    await drain(await r.adapter.startChat(chatInput(r, { env: { ...chatBase.env, ...hostile } })));
    for (const l of r.launches) {
      expect(l.aomOnlyShell).toBe(true);
      // Codex sets shell_environment_policy on every command it starts, past the launch's own strip
      const policy = policyOf(l);
      expect(policy).toContain('HTTPS_PROXY');
      for (const k of ['BASH_ENV', '"ENV"', 'SHELLOPTS', 'BASHOPTS', 'BASH_FUNC_'])
        expect(policy, k).not.toContain(k);
      const env = harnessCliEnv(l);
      for (const k of Object.keys(hostile)) expect(env[k], k).toBeUndefined();
    }
    // a role with a shell (the tester's service bridges live in BASH_ENV): untouched
    await drain(await r.adapter.start(shiftInput(r, { env: { ...base.env, ...hostile } })));
    const full = r.launches.at(-1) as HarnessLaunch;
    expect(full.aomOnlyShell).toBeUndefined();
    for (const k of ['BASH_ENV', '"ENV"', 'SHELLOPTS', 'BASH_FUNC_']) expect(policyOf(full), k).toContain(k);
    expect(harnessCliEnv(full).BASH_ENV).toBe('/h/bashenv.sh');
  });

  it('GWP-922: Codex’s shell gets the JVM form of the proxy (JDK_JAVA_OPTIONS), also in an aom-only session', async () => {
    const policyOf = (l: HarnessLaunch) =>
      l.cmd.args.find((x) => x.startsWith('shell_environment_policy')) ?? '';
    const r = harnessRig();
    await drain(await r.adapter.start(shiftInput(r)));
    await drain(await r.adapter.startChat(chatInput(r)));
    expect(r.launches).toHaveLength(2);
    for (const l of r.launches) {
      const policy = policyOf(l);
      expect(policy).toContain('JDK_JAVA_OPTIONS');
      expect(policy).toContain('-Dhttps.proxyHost=127.0.0.1');
      expect(policy).toContain('-Djdk.http.auth.tunneling.disabledSchemes=');
      expect(policy).toContain('-Dhttp.nonProxyHosts=localhost|127.*|[::1]|0.0.0.0|[::0]');
      expect(policy).not.toMatch(/proxyPassword|proxyUser/);
    }
  });

  it('GWP-444: runs a CEO shift in the harness box with the aom-only shim, in its scratch, no extra host', async () => {
    const r = harnessRig();
    await drain(
      await r.adapter.start({
        ...shiftInput(r, {
          roleKey: 'ceo',
          permissions: { ...PERMS, allowedTools: ['read', 'shell', 'web'] },
        }),
        kind: 'ceo',
        cwd: r.sandbox.scratch,
      }),
    );
    const l = r.launches.at(-1) as HarnessLaunch;
    expect(l.aomOnlyShell).toBe(true);
    expect(l.extraHosts).toEqual([]);
    expect(l.sandbox.cwd).toBe(r.sandbox.scratch);
    // outside its scratch it does not start
    await expect(r.adapter.start({ ...shiftInput(r, { roleKey: 'ceo' }), kind: 'ceo' })).rejects.toThrow(
      /codex_role_refused: a CEO session works in its own scratch folder/,
    );
  });

  describe('GWP-652: the CEO read box on Codex (aom file)', () => {
    const CEO_PERMS = { ...PERMS, allowedTools: ['read', 'shell', 'web'] };
    const ceoInput = (r: ReturnType<typeof harnessRig>, over: object = {}) =>
      ({
        ...shiftInput(r, { roleKey: 'ceo', permissions: CEO_PERMS }),
        kind: 'ceo',
        cwd: r.sandbox.scratch,
        ceoReadBox: true,
        ceoReadClones: ['/clone'],
        readDirs: ['/clone', '/vault'],
        ...over,
      }) as ShiftStartInput;

    it('a woken CEO reads in the box: clones bound, aom-only shell, no shell host, aom file granted', async () => {
      const r = harnessRig();
      const s = await r.adapter.start(ceoInput(r));
      expect(s.inBoxReadRoots).toEqual([r.sandbox.scratch, '/clone', '/vault']);
      await drain(s);
      const l = r.launches.at(-1) as HarnessLaunch;
      expect(l.sandbox.readDirs).toEqual(['/clone', '/vault']);
      expect(l.aomOnlyShell).toBe(true);
      expect(l.replaceShell).toBe(true);
      expect(l.noShellHosts).toBe(true);
      expect(l.extraHosts).toEqual([]);
    });

    it('a failed read box launch retries once restricted: no clone, no grant, a WARN line', async () => {
      const r = harnessRig();
      const host = (r.adapter as unknown as { host: CodexHost }).host;
      const real = host.launch as NonNullable<CodexHost['launch']>;
      let n = 0;
      host.launch = async (l) => {
        if (n++ === 0) throw new Error('box would not start');
        return real(l);
      };
      const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const s = await r.adapter.start(ceoInput(r));
        expect(s.inBoxReadRoots).toBeUndefined();
        await drain(s);
        const text = warn.mock.calls.map((c) => String(c[0])).join('');
        expect(text).toContain('WARN CEO read box: box would not start; the shift runs restricted');
      } finally {
        warn.mockRestore();
      }
      const l = r.launches.at(-1) as HarnessLaunch;
      expect(l.sandbox.readDirs).toEqual(['/vault']);
      expect(l.noShellHosts).toBeUndefined();
      expect(l.aomOnlyShell).toBe(true);
    });

    it('ceoReadBoxMissing: null on Linux in the harness box; a reason on macOS, a failing probe or the native sandbox', () => {
      expect(harnessRig().adapter.ceoReadBoxMissing()).toBeNull();
      expect(harnessRig({ probeOk: false }).adapter.ceoReadBoxMissing()).toMatch(/bwrap not installed/);
      const mk = (platform: NodeJS.Platform, sandbox: 'native' | 'harness') =>
        new CodexAdapter(
          { enabled: true, bin: '/x/codex', authMode: 'login', toolchainPaths: [], sandbox },
          undefined,
          { platform, harnessProbe: () => ({ ok: true, reason: 'ok' }) },
        ).ceoReadBoxMissing();
      expect(mk('darwin', 'harness')).toMatch(/Linux/);
      expect(mk('linux', 'native')).toMatch(/its own sandbox/);
      expect(mk('linux', 'harness')).toBeNull();
    });

    it('everything else is as before: no read box, no shell-host change, no aom file grant', async () => {
      const r = harnessRig();
      const sessions: RuntimeSession[] = [];
      const run = async (s: Promise<RuntimeSession>) => {
        const x = await s;
        sessions.push(x);
        await drain(x);
        return r.launches.at(-1) as HarnessLaunch;
      };
      // a CEO shift not offered the read box
      const plain = await run(r.adapter.start(ceoInput(r, { ceoReadBox: false, ceoReadClones: undefined })));
      expect(plain.sandbox.readDirs).toEqual(['/clone', '/vault']);
      // a CEO chat never gets it, even when the input carries it
      const chat = await run(
        r.adapter.startChat(
          chatInput(r, {
            cwd: r.sandbox.scratch,
            agent: { ...chatInput(r).agent, roleKey: 'ceo', permissions: CEO_PERMS },
            ceoReadBox: true,
            ceoReadClones: ['/clone'],
            readDirs: ['/clone', '/vault'],
          } as never),
        ),
      );
      expect(chat.sandbox.readDirs).toEqual(['/vault']);
      // a builder with a shell, and a role without one
      const builder = await run(r.adapter.start(shiftInput(r, { readDirs: ['/ref'] })));
      const analyst = await run(
        r.adapter.start(
          shiftInput(r, { roleKey: 'analyst', permissions: { ...PERMS, allowedTools: ['read'] } }),
        ),
      );
      expect(builder.aomOnlyShell).toBeUndefined();
      expect(analyst.aomOnlyShell).toBe(true);
      for (const l of [plain, chat, builder, analyst]) expect(l.noShellHosts).toBeUndefined();
      for (const s of sessions) expect(s.inBoxReadRoots).toBeUndefined();
      expect(plain.aomOnlyShell).toBe(true);
      expect(plain.extraHosts).toEqual([]);
    });
  });

  it('path-limited edit: a writer runs in the harness box with a write scope; the native profile is refused', async () => {
    const r = harnessRig();
    await drain(
      await r.adapter.start(
        shiftInput(r, { roleKey: 'writer', permissions: { ...PERMS, writableGlobs: ['docs/**'] } }),
      ),
    );
    const sb = (r.launches.at(-1) as HarnessLaunch).sandbox;
    expect(sb.writeScope?.dirs).toHaveLength(1);
    expect(sb.writeScope?.dirs[0]).toMatch(/\/docs$/);
    // real bubblewrap (where it runs): in-scope writes succeed, the rest of the worktree and other folders fail
    if (realBwrap)
      expectScopedWrites(sb, {
        allowedFile: 'docs/other.md',
        blockedFile: 'package.json',
        outside: binHome(),
      });
    const n = rig({ sandbox: 'native' });
    await expect(
      n.adapter.start(
        shiftInput(n, { roleKey: 'writer', permissions: { ...PERMS, writableGlobs: ['docs/**'] } }),
      ),
    ).rejects.toThrow(/path-limited edit cannot be enforced on this computer/);
    expect(n.fake.calls()).toHaveLength(0);
  });

  it('macOS path-limited edit: the runner Seatbelt box with a key; a login or a box that cannot start is refused', async () => {
    const writer = { roleKey: 'writer', permissions: { ...PERMS, writableGlobs: ['docs/**'] } };
    const mac = (seatbeltOk: boolean, auth: { authMode: 'login' | 'api_key'; apiKey?: string }) => {
      const macLaunches: MacScopedLaunch[] = [];
      const r = rig({
        ...auth,
        host: {
          platform: 'darwin',
          seatbeltProbe: () =>
            seatbeltOk
              ? { ok: true, reason: 'test' }
              : { ok: false, reason: 'sandbox-exec is missing (macOS only)' },
          sandboxProbe: async () => {
            throw new Error("Codex's own sandbox must not be probed for a path-limited session");
          },
          macLaunch: async (l) => {
            macLaunches.push(l);
            const c = l.cmd(45678);
            return {
              command: c,
              proxy: { close: async () => undefined, denied: () => [], asked: () => [] } as never,
              cleanup: async () => undefined,
            };
          },
        },
      });
      return { r, macLaunches };
    };
    const k = mac(true, { authMode: 'api_key', apiKey: 'sk-openai-real' });
    await drain(await k.r.adapter.start(shiftInput(k.r, writer)));
    const l = k.macLaunches.at(-1) as MacScopedLaunch;
    expect(l.sandbox.writeScope?.dirs[0]).toMatch(/\/docs$/);
    expect(l.hiddenFromShell).toBeUndefined();
    expect(l.replaceShell).toBeUndefined();
    expect(l.aomOnlyShell).toBeUndefined();
    const route = l.routes?.[0];
    expect(route?.headers).toEqual({ authorization: 'Bearer sk-openai-real' });
    const c = l.cmd(45678);
    // Codex's own sandbox off (never nested), the model through the bridge port, the box's key is the route's stand-in
    expect(configs(c.args)).toContain('sandbox_mode="danger-full-access"');
    expect(configs(c.args)).toContain('openai_base_url="http://127.0.0.1:45678/openai/v1"');
    expect(route?.bearer).toMatch(/^aom-codex-box-/);
    expect(c.env.CODEX_API_KEY).toBe(route?.bearer);
    expect(JSON.stringify(c)).not.toContain('sk-openai-real');
    expect(k.r.fake.calls()).toHaveLength(1);

    const login = mac(true, { authMode: 'login' });
    await expect(login.r.adapter.start(shiftInput(login.r, writer))).rejects.toThrow(
      /runtime_role_refused: path-limited edit cannot be enforced on this computer: the login file cannot be kept/,
    );
    expect(login.macLaunches).toEqual([]);
    expect(login.r.fake.calls()).toHaveLength(0);

    const down = mac(false, { authMode: 'api_key', apiKey: 'sk-openai-real' });
    await expect(down.r.adapter.start(shiftInput(down.r, writer))).rejects.toThrow(
      /codex_role_refused: path-limited edit cannot be enforced on this computer: the Guildwise app's operating-system write limit/,
    );
    expect(down.macLaunches).toEqual([]);
    expect(down.r.fake.calls()).toHaveLength(0);
  });

  it('Q68: Codex in its own (native) sandbox still refuses a role without a shell', async () => {
    const r = rig({ sandbox: 'native' });
    await expect(
      r.adapter.start(
        shiftInput(r, { roleKey: 'analyst', permissions: { ...PERMS, allowedTools: ['read'] } }),
      ),
    ).rejects.toThrow(/codex_role_refused/);
  });
});

describe('codex adapter: overlapping sessions of one agent keep their own CODEX_HOME', () => {
  const harnessLaunched = (l: HarnessLaunch) => ({
    command: { bin: l.cmd.bin, args: l.cmd.args, env: l.cmd.env },
    proxy: { close: async () => undefined, denied: () => [], asked: () => [] },
    cleanup: async () => undefined,
  });
  const harnessHost = (launches: HarnessLaunch[] = []): CodexHost => ({
    harnessProbe: () => ({ ok: true, reason: 'test' }),
    launch: async (l: HarnessLaunch) => {
      launches.push(l);
      return harnessLaunched(l);
    },
  });
  const waitFor = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 300 && !cond(); i++) await new Promise((res) => setTimeout(res, 20));
    expect(cond()).toBe(true);
  };
  const own = (r: Rig): string[] => {
    try {
      return readdirSync(join(codexHomeOf(r.sandbox), 'aom-sessions'));
    } catch {
      return [];
    }
  };

  it('a session in the harness box is fenced for other branches (GWP-538)', async () => {
    const h = rig({ sandbox: 'harness', host: harnessHost() });
    const hs = await h.adapter.start(shiftInput(h));
    expect(hs.otherBranchesFenced).toBe(true);
    await drain(hs);
  });

  for (const sandboxKind of ['native', 'harness'] as const)
    it(`a chat started during a shift changes nothing the shift reads (${sandboxKind})`, async () => {
      const r = rig({ sandbox: sandboxKind, ...(sandboxKind === 'harness' ? { host: harnessHost() } : {}) });
      const release = join(r.root, 'release');
      r.fake.setMode({ lines: OK_LINES, waitFile: release });
      const a = await r.adapter.start(
        shiftInput(r, { prompt: 'WAIT work', instructionsMarkdown: '# Shift A\n' } as never),
      );
      await waitFor(() => r.fake.calls().length === 1);
      const aStart = r.fake.calls()[0] as Recorded;
      const aHome = aStart.env.CODEX_HOME ?? '';
      expect(aStart.agentsMd).toBe('# Shift A\n');
      // login and rollouts are links into the shared home, never copies
      expect(lstatSync(join(aHome, 'auth.json')).isSymbolicLink()).toBe(true);
      expect(lstatSync(join(aHome, 'sessions')).isSymbolicLink()).toBe(true);
      expect(realpathSync(join(aHome, 'sessions'))).toBe(
        realpathSync(join(codexHomeOf(r.sandbox), 'sessions')),
      );
      await drain(
        await r.adapter.startChat(
          chatInput(r, { instructionsMarkdown: '# Chat B\n' } as Partial<ChatStartInput>),
        ),
      );
      const bStart = r.fake.calls()[1] as Recorded;
      expect(bStart.env.CODEX_HOME).not.toBe(aHome);
      // GWP-657: a chat may only run aom, so its instructions end with the aom-only note
      expect(bStart.agentsMd).toBe(
        sandboxKind === 'harness' ? `# Chat B\n${CODEX_AOM_ONLY_FORM_NOTE}` : '# Chat B\n',
      );
      expect(bStart.rules).not.toBe(aStart.rules);
      // the chat's own home is gone, the shift's is still there; nothing shared holds instructions or config
      expect(own(r)).toEqual([basename(aHome)]);
      for (const f of ['AGENTS.md', 'config.toml', join('rules', 'aom.rules')])
        expect(existsSync(join(codexHomeOf(r.sandbox), f))).toBe(false);
      writeFileSync(release, '');
      await drain(a);
      const aEnd = r.fake.ends()[0] as Recorded;
      expect(aEnd.agentsMd).toBe(aStart.agentsMd);
      expect(aEnd.rules).toBe(aStart.rules);
      // config and MCP are argv: the shift's argv is its own
      expect(aStart.argv).not.toEqual(bStart.argv);
      expect(own(r)).toEqual([]);
      // removing the own home removed the links, never what they point at
      expect(existsSync(join(codexHomeOf(r.sandbox), 'auth.json'))).toBe(true);
      expect(existsSync(join(codexHomeOf(r.sandbox), 'sessions'))).toBe(true);
    });

  it('the own instructions, rules and skills manifest are read-only binds; the own folder is a bind of its own', async () => {
    const launches: HarnessLaunch[] = [];
    const r2 = rig({ sandbox: 'harness', host: harnessHost(launches) });
    await drain(await r2.adapter.start(shiftInput(r2, { instructionsMarkdown: 'X' } as never)));
    const l = launches[0] as HarnessLaunch;
    const ownDir = l.cmd.env.CODEX_HOME as string;
    expect(dirname(ownDir)).toBe(join(codexHomeOf(r2.sandbox), 'aom-sessions'));
    // the writable access is unchanged: the own folder was already writable through the Codex home
    expect(l.sandbox.writable).toEqual([codexHomeOf(r2.sandbox), ownDir]);
    expect(l.sandbox.readonly.some((p) => /aom-sessions[\\/][^\\/]+[\\/]AGENTS\.md$/.test(p))).toBe(true);
    expect(l.sandbox.readonly.some((p) => /aom-sessions[\\/][^\\/]+[\\/]rules$/.test(p))).toBe(true);
    expect(l.sandbox.readonly).toContain(join(ownDir, 'skills.json'));
    // the folder of all sessions is read-only: the own folder cannot be renamed away, a sibling's manifest cannot be changed
    expect(l.sandbox.readonly).toContain(join(codexHomeOf(r2.sandbox), 'aom-sessions'));
  });

  it('the runner writes the skills manifest before the launch, so its read-only bind is never skipped', async () => {
    const seen: { exists: boolean; names: string[] }[] = [];
    const host = harnessHost();
    const r2 = rig({
      sandbox: 'harness',
      host: {
        ...host,
        launch: async (l: HarnessLaunch) => {
          const m = join(l.cmd.env.CODEX_HOME as string, 'skills.json');
          const exists = existsSync(m);
          seen.push({
            exists,
            names: exists
              ? (JSON.parse(readFileSync(m, 'utf8')) as { name: string }[]).map((s) => s.name)
              : [],
          });
          expect(l.sandbox.readonly).toContain(m);
          return (host.launch as NonNullable<CodexHost['launch']>)(l);
        },
      },
    });
    const skill = (name: string) => ({ name, files: { 'SKILL.md': `---\nname: ${name}\n---\n` } });
    await drain(
      await r2.adapter.start(shiftInput(r2, { grantedSkills: [skill('a1'), skill('b2')] } as never)),
    );
    await drain(await r2.adapter.startChat(chatInput(r2)));
    expect(seen).toEqual([
      { exists: true, names: ['a1', 'b2'] },
      // no skills granted: the manifest is still written (empty), so the bind is still made
      { exists: true, names: [] },
    ]);
  });

  // The adapter's own launch spec, run with the REAL bubblewrap (skipped where unprivileged user namespaces are unavailable)
  it.skipIf(!realBwrap)(
    'inside the box the skills manifest can be read but not written, truncated, removed or replaced, nor its folder renamed',
    async () => {
      const launches: HarnessLaunch[] = [];
      const r = rig({ sandbox: 'harness', host: harnessHost(launches) });
      const release = join(r.root, 'release');
      r.fake.setMode({ lines: OK_LINES, waitFile: release });
      const s = await r.adapter.start(
        shiftInput(r, {
          prompt: 'WAIT work',
          grantedSkills: [{ name: 'k1', files: { 'SKILL.md': '---\nname: k1\n---\n' } }],
        } as never),
      );
      await waitFor(() => r.fake.calls().length === 1);
      const l = launches[0] as HarnessLaunch;
      const ownDir = l.cmd.env.CODEX_HOME as string;
      const m = join(ownDir, 'skills.json');
      const before = readFileSync(m, 'utf8');
      const args = harnessBwrapArgs({
        ...l.sandbox,
        proxySocket: join(r.root, 'no-proxy', 'p.sock'),
        bridgePort: 3128,
        hiddenFromShell: [],
      });
      const script = [
        `cat '${m}' >/dev/null && echo READ-OK`,
        `(echo x > '${m}') 2>/dev/null || echo WRITE-NO`,
        `(echo x >> '${m}') 2>/dev/null || echo APPEND-NO`,
        `(: > '${m}') 2>/dev/null || echo TRUNC-NO`,
        `rm -f '${m}' 2>/dev/null; [ -e '${m}' ] && echo RM-NO`,
        `echo y > '${ownDir}/n' && (mv -f '${ownDir}/n' '${m}') 2>/dev/null || echo RENAME-OVER-NO`,
        `(mv '${ownDir}' '${ownDir}.x') 2>/dev/null || echo PARENT-RENAME-NO`,
        `(mkdir '${dirname(ownDir)}/forged') 2>/dev/null || echo SESSIONS-RO`,
        `echo z > '${ownDir}/scratch-file' && echo OWN-DIR-WRITABLE`,
      ].join('; ');
      const res = spawnSync('bwrap', [...args, '--', '/bin/sh', '-c', script], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin' },
      });
      for (const word of [
        'READ-OK',
        'WRITE-NO',
        'APPEND-NO',
        'TRUNC-NO',
        'RM-NO',
        'RENAME-OVER-NO',
        'PARENT-RENAME-NO',
        'SESSIONS-RO',
        'OWN-DIR-WRITABLE',
      ])
        expect(res.stdout, res.stderr).toContain(word);
      expect(readFileSync(m, 'utf8')).toBe(before);
      expect(existsSync(`${ownDir}.x`)).toBe(false);
      expect(existsSync(join(dirname(ownDir), 'forged'))).toBe(false);
      writeFileSync(release, '');
      await drain(s);
      expect(own(r)).toEqual([]);
    },
  );

  it('removes the own home when the session is stopped and when the start fails', async () => {
    const r = rig();
    r.fake.setMode({ lines: OK_LINES, waitFile: join(r.root, 'never') });
    const s = await r.adapter.start(shiftInput(r, { prompt: 'WAIT' } as never));
    await waitFor(() => r.fake.calls().length === 1);
    expect(own(r)).toHaveLength(1);
    await s.stop('test');
    await drain(s);
    await waitFor(() => own(r).length === 0);
    const failing = rig({
      sandbox: 'harness',
      host: {
        ...harnessHost(),
        launch: async () => {
          throw new Error('launch failed');
        },
      },
    });
    await expect(failing.adapter.start(shiftInput(failing))).rejects.toThrow('launch failed');
    expect(own(failing)).toEqual([]);
  });

  it('a chat started during a shift never changes or removes the shift skills; end, stop and failure release only their own', async () => {
    const warnings: string[] = [];
    const r = rig({ host: { warn: (m) => warnings.push(m) } });
    const skill = (name: string, body = 'b') => ({
      name,
      files: { 'SKILL.md': `---\nname: ${name}\n---\n${body}\n` },
    });
    const skillsDir = codexSkillsDirOf(r.sandbox);
    const names = () => (existsSync(skillsDir) ? readdirSync(skillsDir).sort() : []);
    const release = join(r.root, 'release');
    r.fake.setMode({ lines: OK_LINES, waitFile: release });
    const a = await r.adapter.start(
      shiftInput(r, { prompt: 'WAIT work', grantedSkills: [skill('sa'), skill('same')] } as never),
    );
    await waitFor(() => r.fake.calls().length === 1);
    expect((r.fake.calls()[0] as Recorded).skills).toEqual(['sa', 'same']);
    const sameText = readFileSync(join(skillsDir, 'same', 'SKILL.md'), 'utf8');
    // a chat with its own skill and a conflicting one: it ends first
    r.fake.setMode({ lines: OK_LINES });
    await drain(
      await r.adapter.startChat(
        chatInput(r, { grantedSkills: [skill('sb'), skill('same', 'other')] } as Partial<ChatStartInput>),
      ),
    );
    expect((r.fake.calls()[1] as Recorded).skills).toEqual(['sa', 'same', 'sb']);
    expect(warnings.some((m) => m.includes('same'))).toBe(true);
    expect(names()).toEqual(['sa', 'same']);
    expect(readFileSync(join(skillsDir, 'same', 'SKILL.md'), 'utf8')).toBe(sameText);
    // a stopped chat
    r.fake.setMode({ lines: OK_LINES, waitFile: join(r.root, 'never') });
    const c = await r.adapter.startChat(
      chatInput(r, {
        chatId: 'c3',
        message: 'WAIT',
        grantedSkills: [skill('sc')],
      } as Partial<ChatStartInput>),
    );
    await waitFor(() => r.fake.calls().length === 3);
    expect(names()).toEqual(['sa', 'same', 'sc']);
    await c.stop('test');
    await drain(c);
    await waitFor(() => names().length === 2);
    // a start that fails after the lease (the login cannot be copied)
    (r.adapter as any).prepareLogin = async () => {
      throw new Error('no login');
    };
    await expect(
      r.adapter.startChat(
        chatInput(r, { chatId: 'c4', grantedSkills: [skill('sd')] } as Partial<ChatStartInput>),
      ),
    ).rejects.toThrow('no login');
    expect(names()).toEqual(['sa', 'same']);
    writeFileSync(release, '');
    await drain(a);
    expect((r.fake.ends()[0] as Recorded).skills).toEqual(['sa', 'same']);
    expect(names()).toEqual([]);
  });

  it('skills of a crashed session go at the next start (also under another account home); a live session skills stay', async () => {
    const r = rig();
    const skill = (name: string) => ({ name, files: { 'SKILL.md': `---\nname: ${name}\n---\n` } });
    const skillsDir = codexSkillsDirOf(r.sandbox);
    const release = join(r.root, 'release');
    r.fake.setMode({ lines: OK_LINES, waitFile: release });
    const a = await r.adapter.start(
      shiftInput(r, { prompt: 'WAIT', grantedSkills: [skill('live')] } as never),
    );
    await waitFor(() => r.fake.calls().length === 1);
    const dead = join(
      dirname(codexHomeOf(r.sandbox)),
      'codex-acct-other',
      'aom-sessions',
      'crashed.0000aaaa',
    );
    mkdirSync(dead, { recursive: true });
    writeFileSync(join(dead, 'skills.json'), JSON.stringify([{ name: 'orphan', hash: 'x' }]));
    mkdirSync(join(skillsDir, 'orphan'), { recursive: true });
    writeFileSync(join(skillsDir, 'orphan', 'SKILL.md'), 'crashed');
    expect(sweepSessionDirs(join(r.root, 'agents'))).toBe(1);
    r.fake.setMode({ lines: OK_LINES });
    await drain(
      await r.adapter.startChat(chatInput(r, { grantedSkills: [skill('next')] } as Partial<ChatStartInput>)),
    );
    expect((r.fake.calls()[1] as Recorded).skills).toEqual(['live', 'next']);
    expect(readdirSync(skillsDir)).toEqual(['live']);
    writeFileSync(release, '');
    await drain(a);
    expect(existsSync(skillsDir)).toBe(false);
  });

  it('a login Codex rewrote by rename in the own home goes back to the agent copy and the owner', async () => {
    const fresh = j({ tokens: { access_token: 'user-token-2' }, last_refresh: '2026-06-01T00:00:00Z' });
    const r = rig({ mode: { lines: OK_LINES, authTo: fresh, authByRename: true } });
    await drain(await r.adapter.start(shiftInput(r)));
    expect(
      JSON.parse(readFileSync(join(codexHomeOf(r.sandbox), 'auth.json'), 'utf8')).tokens.access_token,
    ).toBe('user-token-2');
    expect(JSON.parse(readFileSync(r.login, 'utf8')).tokens.access_token).toBe('user-token-2');
    expect(own(r)).toEqual([]);
  });
});
