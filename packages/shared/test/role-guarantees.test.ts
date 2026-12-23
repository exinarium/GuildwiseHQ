import { describe, expect, it } from 'vitest';
import {
  agentPlacementProblem,
  BUILTIN_ROLES,
  CLI_HARNESS_RUNTIMES,
  claudeBackendRoleProblem,
  codexRoleProblem,
  isPathLimitedEdit,
  ROLE_GUARANTEE_TEXT,
  type RoleForRuntimeCheck,
  type RuntimeEnvironment,
  runtimeRoleProblem,
  runtimeRoleRefusal,
} from '../src/index.ts';

/** A frozen copy of the verdict (allow or refuse) before the runner's browser tool, for the regression table. */
const OLD_SHELL_BROWSER: Record<string, boolean> = { codex: false, gemini: false, opencode: false };
const OLD_PATH_WRITES: Record<string, { ok: boolean; needsHarness?: boolean }> = {
  codex: { ok: true, needsHarness: true },
  gemini: { ok: true },
  opencode: { ok: true },
};
function oldRefused(runtime: string, role: RoleForRuntimeCheck, env: RuntimeEnvironment): boolean {
  if (!CLI_HARNESS_RUNTIMES.includes(runtime)) return false;
  // DevOps runs in the runner's safety box on opencode (GWP-443)
  if ((role.isDevops || role.roleKey === 'devops') && runtime === 'opencode') return false;
  // and on Gemini and Codex in the runner's harness sandbox (GWP-509); Codex in its own sandbox stays refused
  if ((role.isDevops || role.roleKey === 'devops') && (runtime === 'gemini' || runtime === 'codex'))
    return runtime === 'codex' && env.harness === false;
  // the CEO runs its restricted profile where the shell can be limited to aom (GWP-444)
  if (role.roleKey === 'ceo') return runtime === 'codex' && env.harness === false;
  if (role.isDevops || role.roleKey === 'devops') return true;
  const p = role.permissions;
  if (!p.allowedTools.includes('shell') && runtime === 'codex' && env.harness === false) return true;
  if (p.browser && !OLD_SHELL_BROWSER[runtime]) return true;
  if (isPathLimitedEdit(role)) {
    const w = OLD_PATH_WRITES[runtime];
    return !w?.ok || (!!w.needsHarness && env.harness === false);
  }
  return p.allowedTools.includes('edit') && p.writableGlobs !== null;
}

const ENVS: RuntimeEnvironment[] = [{}, { harness: true }, { harness: false }];
const RUNTIMES = [...CLI_HARNESS_RUNTIMES, 'claude-code', 'mock'];
const roleOf = (r: (typeof BUILTIN_ROLES)[number]): RoleForRuntimeCheck => ({
  roleKey: r.key,
  isDevops: r.key === 'devops',
  permissions: r.permissions,
});
const tester = BUILTIN_ROLES.find((r) => r.key === 'tester');

describe('role guarantees: the tester on every runtime', () => {
  it('has a built-in tester that runs browsers with a write scope', () => {
    expect(tester?.permissions.browser).toBe(true);
    expect(tester?.permissions.writableGlobs).not.toBeNull();
  });

  for (const runtime of RUNTIMES)
    for (const env of ENVS)
      it(`accepts the tester on ${runtime} (${JSON.stringify(env)})`, () => {
        if (!tester) throw new Error('no tester');
        expect(runtimeRoleProblem(runtime, roleOf(tester), env)).toBeNull();
        expect(agentPlacementProblem(runtime, 'gateway:qwen3-coder', roleOf(tester), env)).toBeNull();
      });

  it('codexRoleProblem accepts the tester in and outside the harness', () => {
    if (!tester) throw new Error('no tester');
    expect(codexRoleProblem(roleOf(tester))).toBeNull();
    expect(codexRoleProblem(roleOf(tester), { harness: true })).toBeNull();
    expect(codexRoleProblem(roleOf(tester), { harness: false })).toBeNull();
  });

  it('accepts the tester on a gateway, Bedrock or Vertex model; DevOps on Vertex stays refused, the CEO runs', () => {
    for (const m of ['gateway:qwen3-coder', 'bedrock:us.anthropic.claude', 'vertex:claude-x@1']) {
      expect(claudeBackendRoleProblem(m, { roleKey: 'tester' })).toBeNull();
      // DevOps runs in the runner's box on a gateway or Bedrock; Vertex is refused, naming the three guarantees
      const devops = claudeBackendRoleProblem(m, { roleKey: 'devops', isDevops: true });
      if (!m.startsWith('vertex:')) expect(devops).toBeNull();
      else expect(devops).toContain('approval ceiling, worktree protection, grant folders');
      expect(claudeBackendRoleProblem(m, { roleKey: 'ceo' })).toBeNull();
    }
    expect(claudeBackendRoleProblem('sonnet', { roleKey: 'ceo' })).toBeNull();
    expect(claudeBackendRoleProblem('gateway:m', { roleKey: 'ceo' })).toBeNull();
  });
});

describe('role guarantees: refusals name the guarantee', () => {
  const p = (over = {}) => ({
    allowedTools: ['read', 'edit', 'shell'] as never,
    writableGlobs: null as string[] | null,
    browser: false,
    ...over,
  });
  const cases: Array<[string, RoleForRuntimeCheck, RuntimeEnvironment, string]> = [
    ['codex', { roleKey: 'devops', isDevops: true, permissions: p() }, { harness: false }, 'own_guard'],
    ['codex', { roleKey: 'ceo', permissions: p() }, { harness: false }, 'aom_only_shell'],
    [
      'codex',
      { roleKey: 'analyst', permissions: p({ allowedTools: ['read'] }) },
      { harness: false },
      'aom_only_shell',
    ],
    [
      'codex',
      { roleKey: 'writer', permissions: p({ writableGlobs: ['docs/**'] }) },
      { harness: false },
      'path_scoped_writes',
    ],
    ['gemini', { roleKey: 'office', permissions: p({ writableGlobs: [] }) }, {}, 'path_scoped_writes'],
  ];
  for (const [runtime, role, env, guarantee] of cases)
    it(`${role.roleKey} on ${runtime}: ${guarantee}`, () => {
      const r = runtimeRoleRefusal(runtime, role, env);
      expect(r?.guarantee).toBe(guarantee);
      expect(runtimeRoleProblem(runtime, role, env)).toBe(r?.message);
      const devops = role.roleKey === 'devops';
      if (!devops) expect(r?.message).not.toMatch(/Claude Code/);
      if (devops) expect(r?.message).toContain('approval ceiling, worktree protection, grant folders');
      else if (guarantee !== 'path_scoped_writes' || role.permissions.writableGlobs?.length === 0)
        expect(r?.message).toContain(ROLE_GUARANTEE_TEXT[guarantee as keyof typeof ROLE_GUARANTEE_TEXT]);
      else expect(r?.message).toMatch(/^path-limited edit cannot be enforced/);
    });
});

describe('role guarantees: regression table for every built-in role', () => {
  for (const r of BUILTIN_ROLES)
    it(`${r.key} keeps its verdicts on every runtime (the tester is now accepted)`, () => {
      for (const runtime of RUNTIMES)
        for (const env of ENVS) {
          const role = roleOf(r);
          const refused = runtimeRoleProblem(runtime, role, env) !== null;
          const expected = r.key === 'tester' ? false : oldRefused(runtime, role, env);
          expect({ runtime, env, refused }).toEqual({ runtime, env, refused: expected });
        }
    });

  it('agentPlacementProblem is the runtime rule, then the backend rule on Claude Code', () => {
    for (const r of BUILTIN_ROLES)
      for (const runtime of RUNTIMES)
        for (const model of [undefined, 'sonnet', 'gateway:qwen3-coder']) {
          const role = roleOf(r);
          const expected =
            runtimeRoleProblem(runtime, role) ??
            (runtime === 'claude-code' && model ? claudeBackendRoleProblem(model, role) : null);
          expect(agentPlacementProblem(runtime, model, role)).toBe(expected);
        }
  });
});
