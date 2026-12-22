import { describe, expect, it } from 'vitest';
import {
  agentPlacementProblem,
  BUILTIN_ROLES,
  CEO_AOM_TOOL,
  CEO_GUARANTEES,
  CLI_HARNESS_RUNTIMES,
  ceoFullPowerProblem,
  ceoModelsOnAgentModel,
  chatToolsFor,
  claudeBackendRoleProblem,
  codexRoleProblem,
  DEFAULT_CEO_MODELS,
  DIRECT_RUNTIME_ROLE_TEXT,
  directRuntimeRoleProblem,
  HARNESS_REFUSED_ROLES,
  type RoleForRuntimeCheck,
  type RuntimeEnvironment,
  renderDirectSystemPrompt,
  runtimeAllowsRole,
  runtimeRoleProblem,
  runtimeRoleRefusal,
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
  for (const env of [undefined, ...ENVS])
    out[`codexRoleProblem ${JSON.stringify(env)}`] = codexRoleProblem(role, env);
  for (const model of MODELS) out[`backend ${model}`] = claudeBackendRoleProblem(model, role);
  return out;
}

describe('the CEO on every runtime: other roles keep their verdicts', () => {
  for (const r of BUILTIN_ROLES.filter((x) => x.key !== 'ceo'))
    it(`${r.key}: unchanged on every runtime and backend`, () => {
      expect(verdicts(roleOf(r))).toMatchSnapshot();
    });
});

describe('the CEO on every runtime', () => {
  const ceoDef = BUILTIN_ROLES.find((r) => r.key === 'ceo');
  if (!ceoDef) throw new Error('no CEO role');
  const ceo = roleOf(ceoDef);

  it('runs on every runtime and backend, except Codex in its own sandbox', () => {
    for (const runtime of RUNTIMES)
      for (const env of ENVS) {
        const p = runtimeRoleProblem(runtime, ceo, env);
        if (runtime === 'codex' && env.harness === false) expect(p).not.toBeNull();
        else expect(p).toBeNull();
      }
    for (const runtime of RUNTIMES) expect(runtimeAllowsRole(runtime, ceo)).toBe(true);
    for (const model of MODELS) expect(claudeBackendRoleProblem(model, ceo)).toBeNull();
    expect(codexRoleProblem(ceo, { harness: true })).toBeNull();
    expect(codexRoleProblem(ceo)).toContain(CEO_GUARANTEES.aomShell);
    expect(agentPlacementProblem('claude-code', 'bedrock:x', ceo)).toBeNull();
    expect(HARNESS_REFUSED_ROLES).toEqual([]);
  });

  it('names the guarantee in every refusal left, and never a credential or a bare "not supported"', () => {
    const texts = [
      runtimeRoleProblem('codex', ceo, { harness: false }),
      codexRoleProblem(ceo, { harness: false }),
      ...['opencode', 'gemini', 'codex', 'direct'].map((r) => ceoFullPowerProblem(r)),
      ceoFullPowerProblem('claude-code', 'gateway:qwen3-coder'),
      ceoFullPowerProblem('claude-code', 'bedrock:us.anthropic.claude'),
    ];
    for (const t of texts) {
      expect(t).toMatch(/^the CEO cannot run on /);
      expect(Object.values(CEO_GUARANTEES).some((g) => t?.includes(g))).toBe(true);
      expect(t).not.toMatch(/not supported|full workstation access|https?:|key|token|secret/i);
    }
    expect(runtimeRoleRefusal('codex', ceo, { harness: false })?.guarantee).toBe('aom_only_shell');
  });

  it('keeps full power on Claude Code with a Claude model, and the mock', () => {
    expect(ceoFullPowerProblem('claude-code')).toBeNull();
    expect(ceoFullPowerProblem('claude-code', 'sonnet')).toBeNull();
    expect(ceoFullPowerProblem('mock')).toBeNull();
    expect(ceoFullPowerProblem('opencode')).toContain(CEO_GUARANTEES.fullPower);
    expect(ceoFullPowerProblem('direct')).toContain('a direct model');
  });

  it('takes the direct-model runtime for business roles and the CEO only, with the old text for the others', () => {
    expect(directRuntimeRoleProblem({ roleKey: 'ceo' })).toBeNull();
    expect(directRuntimeRoleProblem({ roleKey: 'analyst', business: true })).toBeNull();
    expect(directRuntimeRoleProblem({ roleKey: 'builder' })).toBe(DIRECT_RUNTIME_ROLE_TEXT);
    expect(directRuntimeRoleProblem({ roleKey: 'devops', isDevops: true })).toBe(DIRECT_RUNTIME_ROLE_TEXT);
    expect(DIRECT_RUNTIME_ROLE_TEXT).toMatch(/^the direct API models have no shell or edit tools/);
  });

  it("gives the CEO's chat its aom tool, and nobody else", () => {
    expect(chatToolsFor({ ceo: true }).map((t) => t.name)).toContain('aom');
    expect(chatToolsFor({ ceo: true })[0]).toBe(CEO_AOM_TOOL);
    expect(chatToolsFor().map((t) => t.name)).not.toContain('aom');
    expect(CEO_AOM_TOOL.via).toBe('cli');
    expect(CEO_AOM_TOOL.input.safeParse({ verb: 'ceo', args: ['backlog', 'add'] }).success).toBe(true);
    expect(CEO_AOM_TOOL.input.safeParse({ verb: 'board', args: ['x'] }).success).toBe(false);
    expect(CEO_AOM_TOOL.input.safeParse({ verb: 'ceo', args: [] }).success).toBe(false);
  });

  it("moves every CEO model to the agent's new model, keeping the efforts", () => {
    const m = ceoModelsOnAgentModel(DEFAULT_CEO_MODELS, 'openai/gpt-5');
    for (const k of ['wake', 'review', 'chat', 'handover'] as const) {
      expect(m[k].model).toBe('openai/gpt-5');
      expect(m[k].effort).toBe(DEFAULT_CEO_MODELS[k].effort);
    }
  });

  it('says the CEO acts through the aom tool in the direct-model chat instructions', () => {
    const text = renderDirectSystemPrompt({
      chat: {
        agent: { name: 'Ada', roleKey: 'ceo', seniority: 'senior' },
        context: { ceo: { brief: 'BRIEF-TEXT' } } as never,
      },
      tools: chatToolsFor({ ceo: true }),
    });
    expect(text).toContain('only through the `aom` tool');
    expect(text).toContain('BRIEF-TEXT');
    const other = renderDirectSystemPrompt({
      chat: { agent: { name: 'Bo', roleKey: 'builder', seniority: 'senior' }, context: {} as never },
      tools: chatToolsFor(),
    });
    expect(other).toContain('cannot read the repositories, change anything');
  });
});
