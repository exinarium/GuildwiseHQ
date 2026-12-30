import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { devopsWorkProblem } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeAccountRegistry } from '../src/adapters/claude-accounts.ts';
import { backendRoleProblem } from '../src/adapters/claude-backend.ts';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { START_FAILURE } from '../src/adapters/start-failure.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import type { BackendConfig } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterEach(cleanupTmp);

describe('backendRoleProblem with the workstation switch', () => {
  const ceo = { roleKey: 'ceo', model: 'gateway:qwen3-coder' };
  const devops = { roleKey: 'devops', isDevops: true, model: 'gateway:qwen3-coder' };
  // the box reaches Bedrock through the runner's signed route
  const devopsBedrock = { roleKey: 'devops', isDevops: true, model: 'bedrock:qwen3-coder' };
  // the box reaches Vertex AI through the runner's route too (GWP-522)
  const devopsVertex = { roleKey: 'devops', isDevops: true, model: 'vertex:qwen3-coder' };

  it('without the switch, the shared role rule decides: the CEO and DevOps run on every backend the box carries', () => {
    expect(backendRoleProblem(ceo)).toBeNull();
    expect(backendRoleProblem(devops)).toBeNull();
    expect(backendRoleProblem(devopsBedrock)).toBeNull();
    expect(backendRoleProblem(devopsVertex)).toBeNull();
  });

  it('lets them run when the switch chose exactly that backend and model', () => {
    const o = { backend: 'gateway', model: 'qwen3-coder' };
    expect(backendRoleProblem({ ...ceo, workstationOverride: o })).toBeNull();
    expect(backendRoleProblem({ ...devops, workstationOverride: o })).toBeNull();
    expect(
      backendRoleProblem({
        ...devopsVertex,
        workstationOverride: { backend: 'vertex', model: 'qwen3-coder' },
      }),
    ).toBeNull();
  });

  it('a switch that names another backend or model than the one started lifts nothing', () => {
    for (const agent of [devops, devopsVertex])
      for (const workstationOverride of [
        { backend: 'vertex', model: 'other' },
        { backend: 'gateway', model: 'other' },
        { backend: 'bedrock', model: 'qwen3-coder' },
      ])
        expect(backendRoleProblem({ ...agent, workstationOverride })).toBe(backendRoleProblem(agent));
  });

  it('a matching switch does not lift what the DevOps box cannot carry: a Bedrock ARN, or a scan on a backend; release prep on a backend runs in the box (GWP-566)', () => {
    const arn = 'arn:aws:bedrock:us-east-1:123:application-inference-profile/abc';
    const model = `bedrock:${arn}`;
    const adapter = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({
        bin: '/usr/bin/true',
        authMode: 'api_key',
        apiKey: 'sk-ant-test-key',
      }),
      runnerPaths(join(tmp(), 'data')),
      {
        home: '/home/owner',
        providers: {
          getBackend: () =>
            ({
              id: 'bedrock',
              source: 'workstation',
              fields: { region: 'us-east-1', bearerToken: 'k' },
              models: [],
            }) as unknown as BackendConfig,
        },
      } as never,
    ) as unknown as { boxModelMissing(agent: unknown): string | null };
    // the role rule lets the switched model through, the box itself still refuses it
    expect(
      backendRoleProblem({
        roleKey: 'devops',
        isDevops: true,
        model,
        workstationOverride: { backend: 'bedrock', model: arn },
      }),
    ).toBeNull();
    expect(adapter.boxModelMissing({ model })).toMatch(/not ARNs/);
    for (const m of [devops.model, devopsBedrock.model, devopsVertex.model]) {
      // a read-only scan runs outside any box: still refused on every backend; no switch reaches this rule
      expect(devopsWorkProblem('claude-code', m, 'scan')).toMatch(
        /a read-only scan on a backend model would run outside the Guildwise app's safety box/,
      );
      // GWP-566: release prep runs in the outer box narrowed for it, which carries the backend's model calls
      expect(devopsWorkProblem('claude-code', m, 'prep')).toBeNull();
    }
  });

  it('other roles are unchanged', () => {
    expect(backendRoleProblem({ roleKey: 'builder', model: 'gateway:x' })).toBeNull();
  });
});

describe('Claude sign-in guard', () => {
  // A real main account: no monitor is forced; what the home folder and the configuration hold decides.
  const adapterWith = (cfg: Record<string, unknown> = {}, prep?: (home: string) => void) => {
    const root = tmp();
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    prep?.(home);
    const accounts = new ClaudeAccountRegistry({
      home,
      accounts: () => [],
      mainCredential: () => ClaudeRuntimeConfigSchema.parse(cfg) as never,
      env: {},
      platform: 'linux',
    });
    const adapter = new ClaudeCodeAdapter(ClaudeRuntimeConfigSchema.parse(cfg), runnerPaths(root), {
      home,
      accounts,
    });
    return { adapter, main: accounts.main };
  };
  const signIn = (home: string) => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'x', expiresAt: Date.now() + 3_600_000 } }),
    );
  };

  it('refuses a plain Claude model on a workstation never signed in to Claude, before claude is spawned', () => {
    const { adapter, main } = adapterWith();
    expect(main.auth.state).toBe('ok');
    expect(() => adapter.assertClaudeSignIn(undefined, main)).toThrow(/^claude_not_signed_in:/);
  });

  it('marks a missing sign-in, an unknown account and an unavailable sandbox with their start failure codes, messages unchanged', () => {
    const { adapter, main } = adapterWith();
    let signIn: unknown;
    try {
      adapter.assertClaudeSignIn(undefined, main);
    } catch (err) {
      signIn = err;
    }
    expect(signIn).toMatchObject({
      code: START_FAILURE.signIn,
      message:
        'claude_not_signed_in: this computer has no Claude sign-in; sign in, or turn on "Run every agent on this computer on one backend and model" under Computers',
    });
    const a = adapter as unknown as { account(k: string): unknown; assertCanRun(): void };
    expect(() => a.account('work')).toThrow(
      expect.objectContaining({ code: START_FAILURE.accountMissing, message: 'account_missing:work' }),
    );
    vi.spyOn(adapter, 'sandboxStatus').mockReturnValue({ state: 'unavailable', reason: 'no bwrap' } as never);
    expect(() => a.assertCanRun()).toThrow(
      expect.objectContaining({
        code: START_FAILURE.privateSpace,
        message: 'the Claude Code sandbox is unavailable: no bwrap',
      }),
    );
  });

  it('lets a backend session through', () => {
    const { adapter, main } = adapterWith();
    expect(() => adapter.assertClaudeSignIn({}, main)).not.toThrow();
  });

  it('lets a machine login, an API key, a token or an apiKeyHelper through', () => {
    for (const { cfg, prep } of [
      { cfg: {}, prep: signIn },
      { cfg: { authMode: 'api_key', apiKey: 'sk-test' }, prep: undefined },
      { cfg: { authMode: 'oauth', oauthToken: 'tok' }, prep: undefined },
      {
        cfg: {},
        prep: (home: string) => {
          mkdirSync(join(home, '.claude'), { recursive: true });
          writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: 'echo k' }));
        },
      },
    ]) {
      const { adapter, main } = adapterWith(cfg, prep);
      expect(() => adapter.assertClaudeSignIn(undefined, main)).not.toThrow();
    }
  });
});

describe('main account sign-in presence', () => {
  const registry = (home: string, opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}) =>
    new ClaudeAccountRegistry({
      home,
      accounts: () => [],
      mainCredential: () => ({ authMode: 'default' }),
      env: opts.env ?? {},
      platform: opts.platform ?? 'linux',
    });

  it('a workstation never signed in reports main as none, not a trusted ok', () => {
    const reg = registry(tmp());
    expect(reg.main.info().login).toBe('ok');
    expect(reg.refreshMainPresence()).toBe(true);
    expect(reg.main.info().login).toBe('none');
    expect(reg.anyUsable()).toBe(false);
    // unchanged on the next look
    expect(reg.refreshMainPresence()).toBe(false);
  });

  it('a sign-in made later marks main ok again', () => {
    const home = tmp();
    const reg = registry(home);
    reg.refreshMainPresence();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: {} }));
    expect(reg.refreshMainPresence()).toBe(true);
    expect(reg.main.auth.state).toBe('ok');
  });

  it('a token in the environment counts as a sign-in', () => {
    const reg = registry(tmp(), { env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' } });
    expect(reg.refreshMainPresence()).toBe(false);
    expect(reg.main.auth.state).toBe('ok');
  });

  it('an expired login is left to the probes', () => {
    const home = tmp();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: {} }));
    const reg = registry(home);
    reg.main.auth.markExpired();
    expect(reg.refreshMainPresence()).toBe(false);
    expect(reg.main.auth.state).toBe('expired');
  });

  it('macOS: the keychain login is seen through the signed-in profile', () => {
    const home = tmp();
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@b.c' } }));
    expect(registry(home, { platform: 'darwin' }).main.mainHoldsCredential()).toBe(true);
    expect(registry(tmp(), { platform: 'darwin' }).main.mainHoldsCredential()).toBe(false);
  });
});
