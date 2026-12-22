import { describe, expect, it } from 'vitest';
import {
  BUILTIN_ROLES,
  CLI_HARNESS_RUNTIMES,
  claudeBackendRoleProblem,
  codexRoleProblem,
  type RoleForRuntimeCheck,
  type RuntimeEnvironment,
  runtimeAllowsRole,
  runtimeRoleProblem,
} from '../src/index.ts';

const ENVS: RuntimeEnvironment[] = [{}, { harness: true }, { harness: false }];
const RUNTIMES = [...CLI_HARNESS_RUNTIMES, 'claude-code', 'mock', 'direct'];
const MODELS = ['sonnet', 'gateway:qwen3-coder', 'bedrock:us.anthropic.claude', 'vertex:claude-x@1'];
const roleOf = (r: (typeof BUILTIN_ROLES)[number]): RoleForRuntimeCheck => ({
  roleKey: r.key,
  isDevops: r.key === 'devops',
  permissions: r.permissions,
});

/** Every verdict of the shared rule for one role: the snapshot of the non-CEO roles was taken on the base commit. */
function verdicts(role: RoleForRuntimeCheck): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const runtime of RUNTIMES)
    for (const env of ENVS) {
      out[`${runtime} ${JSON.stringify(env)}`] = runtimeRoleProblem(runtime, role, env);
      out[`${runtime} ${JSON.stringify(env)} allows`] = String(runtimeAllowsRole(runtime, role));
    }
  for (const env of [undefined, ...ENVS]) out[`codexRoleProblem ${JSON.stringify(env)}`] = codexRoleProblem(role, env);
  for (const model of MODELS) out[`backend ${model}`] = claudeBackendRoleProblem(model, role);
  return out;
}

describe('the CEO on every runtime: other roles keep their verdicts', () => {
  for (const r of BUILTIN_ROLES.filter((x) => x.key !== 'ceo'))
    it(`${r.key}: unchanged on every runtime and backend`, () => {
      expect(verdicts(roleOf(r))).toMatchSnapshot();
    });
});
