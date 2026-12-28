import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerConfigSchema, saveConfig } from '../src/config.ts';
import { signInRoute } from '../src/integrations/ai-connect.ts';
import { ClaudeCodeIntegration } from '../src/integrations/claude-code.ts';
import { headlessEnv } from '../src/integrations/headless.ts';
import type { AdapterEnv } from '../src/integrations/types.ts';
import { runnerPaths } from '../src/paths.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { fakeExec } from './integrations-helpers.ts';

cleanupTmp();

const saved = process.env.AOM_RUNNER_POLICY_DIR;
afterEach(() => {
  if (saved === undefined) delete process.env.AOM_RUNNER_POLICY_DIR;
  else process.env.AOM_RUNNER_POLICY_DIR = saved;
});

function paths() {
  const dir = tmp('aom-route-');
  const p = runnerPaths(dir);
  mkdirSync(p.secrets, { recursive: true, mode: 0o700 });
  saveConfig(
    p.config,
    RunnerConfigSchema.parse({
      serverUrl: 'http://x',
      workstationId: '22222222-2222-4222-8222-222222222222',
      runnerToken: 'aomr_x',
    }),
  );
  return p;
}

describe('signInRoute: the main Claude sign-in by mode and platform', () => {
  it('a Mac always signs in with a token (no login keychain for the runner user)', () => {
    expect(signInRoute('claude-code', 'dedicated', 'darwin').method).toBe('setup_token');
    expect(signInRoute('claude-code', 'current', 'darwin').method).toBe('setup_token');
    expect(signInRoute('claude-code', 'dedicated', 'linux').method).toBe('claude_login');
    expect(signInRoute('claude-code', 'current', 'linux').method).toBe('setup_token');
    expect(signInRoute('codex', 'dedicated', 'darwin').method).toBe('codex_login');
  });
});

describe('headlessEnv: the runner-user mode the command line signs in with', () => {
  it('comes from the policy; no policy is "current"; an override wins', () => {
    const p = paths();
    const policy = tmp('aom-policy-');
    process.env.AOM_RUNNER_POLICY_DIR = policy;
    expect(headlessEnv(p).runnerUserMode?.()).toBe('current');
    writeFileSync(
      join(policy, 'policy.json'),
      JSON.stringify({ runnerUser: { mode: 'dedicated', name: 'guildwise-runner' } }),
    );
    expect(headlessEnv(p).runnerUserMode?.()).toBe('dedicated');
    expect(headlessEnv(p, { runnerUserMode: () => 'current' }).runnerUserMode?.()).toBe('current');
  });
});

describe('ClaudeCodeIntegration on a Mac in dedicated mode', () => {
  const env = (platform: NodeJS.Platform): AdapterEnv => {
    const e = headlessEnv(paths(), {
      exec: fakeExec([{ match: (_c, a) => a[0] === 'auth', result: { stdout: '{"loggedIn":false}' } }]).exec,
      platform,
      runnerUserMode: () => 'dedicated',
    });
    e.claude = { ...e.claude, blocked: () => false, authState: () => 'ok' };
    return e;
  };

  it('never starts claude auth login (it cannot work); the status names the token sign-in', async () => {
    const a = new ClaudeCodeIntegration(env('darwin'));
    expect(await a.begin('', 'claude_login')).toMatchObject({ code: 'unsupported' });
    expect((await a.status('')).signInMethod).toBe('setup_token');
    expect(await a.begin('', 'setup_token')).toMatchObject({ args: ['setup-token'], pty: true });
  });

  it('Linux in dedicated mode keeps claude auth login', async () => {
    const a = new ClaudeCodeIntegration(env('linux'));
    expect(await a.begin('', 'claude_login')).toMatchObject({ args: ['auth', 'login', '--claudeai'] });
    expect((await a.status('')).signInMethod).toBe('claude_login');
  });
});
