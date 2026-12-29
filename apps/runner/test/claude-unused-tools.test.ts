import { BUILTIN_ROLES, BUSINESS_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  AUTO_MEMORY_OFF_ENV,
  boxedModelEnv,
  buildClaudeChatCommand,
  buildClaudeCommand,
  buildClaudeOwnerTurnCommand,
  sessionEnv,
} from '../src/adapters/claude-code.ts';
import {
  agentEnv,
  buildCeoReadBoxSettings,
  buildCeoSettings,
  buildChatSettings,
  buildDevopsBoxSettings,
  buildDevopsChatSettings,
  buildMentionWorkSettings,
  buildShiftSettings,
  type ClaudeSettings,
  consultShiftSettings,
  forRunnerBox,
  SESSION_TOOLS_DENIED,
  UNUSED_TOOLS_DENIED,
} from '../src/adapters/claude-policy.ts';
import { directModelAccess, scopedClaudeEnv } from '../src/adapters/claude-scoped-box.ts';
import { buildCodexCommand } from '../src/adapters/codex.ts';
import { buildGeminiCommand } from '../src/adapters/gemini.ts';
import { buildOpencodeCommand } from '../src/adapters/opencode.ts';
import type { ChatStartInput, OwnerTurnInput, ShiftStartInput } from '../src/adapters/types.ts';
import { modelProxyPlan } from '../src/box/launch.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { POLICY_PATHS, policyCtx } from './policy-fixtures.ts';

const UNUSED = ['Workflow', 'ReportFindings'];
const MEMORY = 'CLAUDE_CODE_DISABLE_AUTO_MEMORY';
const cfg = () => ClaudeRuntimeConfigSchema.parse({});
const builder = BUILTIN_ROLES.find((r) => r.key === 'builder');
const ceo = BUILTIN_ROLES.find((r) => r.key === 'ceo');
const devops = BUILTIN_ROLES.find((r) => r.key === 'devops');
if (!builder || !ceo || !devops) throw new Error('roles');

const denies = (s: ClaudeSettings) => s.permissions.deny;
const expectUnusedDenied = (s: ClaudeSettings) => {
  for (const name of UNUSED) expect(denies(s)).toContain(name);
};

const shift = (over: Partial<ShiftStartInput> = {}): ShiftStartInput => ({
  shiftId: 's1',
  prompt: '# TOY-1: Add greeting',
  instructionsMarkdown: '# Who you are',
  cwd: '/data/worktrees/TOY/TOY-1',
  sandbox: POLICY_PATHS,
  agent: {
    agentId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    name: 'Ada',
    roleKey: 'builder',
    seniority: 'junior',
    runtime: 'claude-code',
    model: 'sonnet',
    effort: 'medium',
    skills: [],
    permissions: builder.permissions,
    isDevops: false,
  },
  env: { AOM_SHIFT_TOKEN: 'tok', AOM_SHIFT_ID: 's1', PATH: '/data/bin:/usr/bin' },
  addDirs: [],
  maxShiftMinutes: 30,
  ...over,
});
const devopsAgent = { ...shift().agent, roleKey: 'devops', permissions: devops.permissions, isDevops: true };
const chat = (over: Partial<ChatStartInput> = {}): ChatStartInput => ({
  chatId: 'c1',
  message: 'hello',
  cwd: POLICY_PATHS.scratch,
  sandbox: POLICY_PATHS,
  agent: shift().agent,
  env: { AOM_SHIFT_TOKEN: 'tok', PATH: '/data/bin:/usr/bin' },
  readOnly: false,
  ...over,
});

describe('unused Claude Code tools are denied by name, in their own list', () => {
  it('the list holds exactly Workflow and ReportFindings', () => {
    expect(UNUSED_TOOLS_DENIED).toEqual(UNUSED);
  });

  it('SESSION_TOOLS_DENIED keeps exactly its previous entries and neither unused tool', () => {
    expect(SESSION_TOOLS_DENIED).toEqual([
      'ListAgents',
      'SendMessage',
      'RemoteTrigger',
      'CronCreate',
      'CronDelete',
      'CronList',
      'ScheduleWakeup',
      'PushNotification',
      'EnterWorktree',
      'ExitWorktree',
    ]);
    for (const name of UNUSED) expect(SESSION_TOOLS_DENIED).not.toContain(name);
  });

  describe('normal launch: every role', () => {
    for (const role of [...BUILTIN_ROLES, ...BUSINESS_ROLES]) {
      it(`${role.key}`, () => {
        const isDevops = role.key === 'devops';
        expectUnusedDenied(
          buildShiftSettings(role.permissions, policyCtx(), POLICY_PATHS, role.key, isDevops),
        );
        // a reviewer run uses the same builder, offline
        expectUnusedDenied(
          buildShiftSettings(role.permissions, policyCtx(), POLICY_PATHS, role.key, isDevops, {
            offline: true,
          }),
        );
      });
    }
    it('consult and mention', () => {
      expectUnusedDenied(consultShiftSettings(policyCtx(), POLICY_PATHS));
      expectUnusedDenied(buildMentionWorkSettings(builder.permissions, policyCtx(), POLICY_PATHS));
    });
  });

  describe('chat launch', () => {
    it('read-only and read-write chats, CEO, CEO read box and DevOps chat', () => {
      expectUnusedDenied(buildChatSettings(true, [], policyCtx(), POLICY_PATHS));
      expectUnusedDenied(buildChatSettings(false, [], policyCtx(), POLICY_PATHS));
      expectUnusedDenied(buildCeoSettings(policyCtx(), POLICY_PATHS));
      expectUnusedDenied(buildCeoReadBoxSettings(policyCtx(), POLICY_PATHS, ['/data/vaults/v1']));
      expectUnusedDenied(buildDevopsChatSettings(devops.permissions, policyCtx(), POLICY_PATHS));
    });
  });

  describe('box launch', () => {
    it('inner and outer DevOps box keep both denies through forRunnerBox', () => {
      const inner = buildDevopsBoxSettings(devops.permissions, policyCtx(), POLICY_PATHS);
      expectUnusedDenied(inner);
      expectUnusedDenied(forRunnerBox(inner, 'inner').settings);
      const outer = buildShiftSettings(devops.permissions, policyCtx(), POLICY_PATHS, 'devops', true);
      expectUnusedDenied(forRunnerBox(outer, 'outer').settings);
    });
    it('a path-limited (scoped) box of any role keeps both denies', () => {
      for (const role of BUILTIN_ROLES) {
        const s = buildShiftSettings(role.permissions, policyCtx(), POLICY_PATHS, role.key, false);
        expectUnusedDenied(forRunnerBox(s, 'inner').settings);
      }
    });
  });

  it('the CLI arguments do not change: the denies live in the settings file only', () => {
    const args = buildClaudeCommand(shift(), cfg()).args.join(' ');
    for (const name of UNUSED) expect(args).not.toContain(name);
  });
});

describe("Claude Code's own auto memory is off in every runner session", () => {
  it('the switch is the documented variable', () => {
    expect(AUTO_MEMORY_OFF_ENV).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  });

  describe('normal launch', () => {
    const cases: Record<string, ShiftStartInput> = {
      plain: shift(),
      card: shift({ kind: 'card' }),
      devops: shift({ agent: devopsAgent }),
      'devops scan': shift({ agent: devopsAgent, devopsGuard: { readOnlyScan: true } as never }),
      'devops box': shift({ agent: devopsAgent, devopsBox: true } as never),
    };
    for (const [name, input] of Object.entries(cases))
      it(name, () => {
        expect(buildClaudeCommand(input, cfg(), {}).env[MEMORY]).toBe('1');
      });
    it('the session env itself, whatever the parent process has', () => {
      expect(sessionEnv(shift(), cfg(), { [MEMORY]: '0' })[MEMORY]).toBe('1');
    });
  });

  describe('chat launch', () => {
    it('a plain, read-only and DevOps chat', () => {
      expect(buildClaudeChatCommand(chat(), cfg(), {}).env[MEMORY]).toBe('1');
      expect(buildClaudeChatCommand(chat({ readOnly: true }), cfg(), {}).env[MEMORY]).toBe('1');
      expect(buildClaudeChatCommand(chat({ agent: devopsAgent }), cfg(), {}).env[MEMORY]).toBe('1');
    });
  });

  describe('box launch', () => {
    it('the DevOps box and the scoped box keep the variable of the command they wrap', () => {
      const cmd = buildClaudeCommand(shift({ agent: devopsAgent, devopsBox: true } as never), cfg(), {});
      const plan = modelProxyPlan({ kind: 'api_key', apiKey: 'sk-ant-real' });
      expect(boxedModelEnv(cmd.env, plan, 3128)[MEMORY]).toBe('1');
      expect(
        scopedClaudeEnv(buildClaudeCommand(shift(), cfg(), {}).env, directModelAccess(plan, 3128))[MEMORY],
      ).toBe('1');
    });
  });

  it("the owner's own Claude Code turn is left as it was: no switch, the owner's settings are not touched", () => {
    const owner: OwnerTurnInput = {
      chatId: 'c1',
      mode: 'owner',
      message: 'hi',
      cwd: '/home/owner',
      agent: { ...shift().agent, roleKey: 'ceo', permissions: ceo.permissions },
      env: { AOM_SHIFT_TOKEN: 't' },
      turnDir: '/runner/ceo-turns/c1',
    };
    const cmd = buildClaudeOwnerTurnCommand(owner, cfg(), { HOME: '/home/owner' });
    expect(cmd.env[MEMORY]).toBeUndefined();
    expect(JSON.stringify(cmd.args)).not.toContain(MEMORY);
  });

  it("the session's config dir is the agent's own, never the owner's ~/.claude", () => {
    const env = sessionEnv(shift(), cfg(), { HOME: '/home/me' });
    expect(env.CLAUDE_CONFIG_DIR).toBe(POLICY_PATHS.configDir);
    expect(JSON.stringify(env)).not.toContain('/home/me/.claude');
  });
});

describe('other runtimes get the same launch as before', () => {
  const clean = (v: unknown) => {
    const text = JSON.stringify(v);
    expect(text).not.toContain(MEMORY);
    for (const name of UNUSED) expect(text).not.toContain(name);
  };

  it('agentEnv (shared by Codex, Gemini and OpenCode) adds nothing', () => {
    expect(
      agentEnv(
        { HOME: '/agent/home', AOM_SHIFT_TOKEN: 't' },
        { KEY: 'k' },
        { PATH: '/usr/bin', LANG: 'C' },
        { X: '1' },
      ),
    ).toEqual({ PATH: '/usr/bin', LANG: 'C', HOME: '/agent/home', AOM_SHIFT_TOKEN: 't', KEY: 'k', X: '1' });
  });

  it('Codex', () => {
    const c = buildCodexCommand(
      {
        prompt: 'P',
        cwd: '/work/wt',
        model: 'gpt-6',
        shellEnv: {},
        profile: {
          cwd: '/work/wt',
          readOnlyCwd: false,
          sandbox: { home: '/a/home', scratch: '/a/scratch', tmp: '/tmp/aom-abc' },
          gitDirs: [],
          mayCommit: false,
          readDirs: [],
          addDirs: [],
          toolchainReadPaths: [],
          aomReadPaths: [],
          codexReadPaths: [],
        },
        web: false,
        codexHome: '/c',
      },
      { enabled: true, bin: '/usr/bin/codex', authMode: 'login', toolchainPaths: [] },
      { PATH: '/usr/bin' },
    );
    clean(c);
    expect(c.env).toEqual({ PATH: '/usr/bin', CODEX_HOME: '/c' });
  });

  it('Gemini', () => {
    const c = buildGeminiCommand(
      {
        prompt: 'P',
        model: 'gemini-2.5-pro',
        includeDirs: [],
        policyFile: '/g/.gemini/aom-policy.toml',
        sessionEnv: { PATH: '/runner/bin:/usr/bin', HOME: '/agent/home' },
        ghome: '/agent/gemini',
        bridgePort: 3128,
        auth: 'login',
      },
      { bin: '/bin/gemini' },
      { PATH: '/usr/bin' },
    );
    clean(c);
    expect(Object.keys(c.env).filter((k) => k.startsWith('CLAUDE_'))).toEqual([]);
  });

  it('OpenCode', () => {
    const c = buildOpencodeCommand(
      {
        prompt: 'P',
        model: 'openai/gpt-5',
        sessionEnv: { PATH: '/runner/bin:/usr/bin', HOME: '/agent/home' },
        configContent: { model: 'openai/gpt-5' },
        ohome: '/agent/opencode',
      },
      { bin: '/bin/opencode' },
      { PATH: '/usr/bin' },
    );
    clean(c);
    expect(c.args).toEqual(['run', '--format', 'json', '--model=openai/gpt-5']);
    expect(Object.keys(c.env).filter((k) => k.startsWith('CLAUDE_'))).toEqual([]);
  });
});
