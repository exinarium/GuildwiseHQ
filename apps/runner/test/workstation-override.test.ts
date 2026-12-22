import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAuthMonitor } from '../src/adapters/claude-auth.ts';
import { backendRoleProblem } from '../src/adapters/claude-backend.ts';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterEach(cleanupTmp);

describe('backendRoleProblem with the workstation switch', () => {
  const ceo = { roleKey: 'ceo', model: 'gateway:qwen3-coder' };
  const devops = { roleKey: 'devops', isDevops: true, model: 'gateway:qwen3-coder' };

  it('still refuses the CEO and DevOps on a backend model they chose themselves', () => {
    expect(backendRoleProblem(ceo)).toMatch(/Claude login/);
    expect(backendRoleProblem(devops)).toMatch(/Claude login/);
  });

  it('lets them run when the switch chose exactly that backend and model', () => {
    const o = { backend: 'gateway', model: 'qwen3-coder' };
    expect(backendRoleProblem({ ...ceo, workstationOverride: o })).toBeNull();
    expect(backendRoleProblem({ ...devops, workstationOverride: o })).toBeNull();
  });

  it('refuses when the switch names another backend or model than the one started', () => {
    expect(
      backendRoleProblem({ ...ceo, workstationOverride: { backend: 'gateway', model: 'other' } }),
    ).not.toBeNull();
    expect(
      backendRoleProblem({ ...ceo, workstationOverride: { backend: 'bedrock', model: 'qwen3-coder' } }),
    ).not.toBeNull();
  });

  it('other roles are unchanged', () => {
    expect(backendRoleProblem({ roleKey: 'builder', model: 'gateway:x' })).toBeNull();
  });
});

describe('Claude sign-in guard', () => {
  const adapterWith = (state: 'ok' | 'none', cfg: Record<string, unknown> = {}) => {
    const auth = new ClaudeAuthMonitor();
    if (state === 'none') auth.markNone();
    const root = tmp();
    return new ClaudeCodeAdapter(ClaudeRuntimeConfigSchema.parse(cfg), runnerPaths(root), {
      auth,
      home: root,
    });
  };
  const main = { main: true } as never;

  it('refuses a plain Claude model with no sign-in, before claude is spawned', () => {
    expect(() => adapterWith('none').assertClaudeSignIn(undefined, main)).toThrow(/^claude_not_signed_in:/);
  });

  it('lets a backend session, a signed-in workstation or an API key through', () => {
    expect(() => adapterWith('none').assertClaudeSignIn({}, main)).not.toThrow();
    expect(() => adapterWith('ok').assertClaudeSignIn(undefined, main)).not.toThrow();
    expect(() =>
      adapterWith('none', { authMode: 'api_key', apiKey: 'sk-test' }).assertClaudeSignIn(undefined, main),
    ).not.toThrow();
  });
});
