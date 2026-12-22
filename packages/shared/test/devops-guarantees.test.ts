import { describe, expect, it } from 'vitest';
import {
  CLI_HARNESS_RUNTIMES,
  CODEX_RUNTIME,
  claudeBackendRoleProblem,
  codexRoleProblem,
  DEVOPS_BOX_BACKENDS,
  DEVOPS_GUARANTEES,
  devopsGuaranteeProblem,
  devopsRuntimeProblem,
  devopsUnboxedProblem,
  devopsWorkProblem,
  HARNESS_REFUSED_ROLES,
  RUNTIME_GUARANTEES,
  runtimeRoleProblem,
} from '../src/index.ts';

const perms = () => ({ allowedTools: ['read', 'edit', 'shell'], writableGlobs: null, browser: false });
const NAMES = Object.values(DEVOPS_GUARANTEES);
const namesAGuarantee = (s: string | null): boolean => s !== null && NAMES.some((n) => s.includes(n));

describe('DevOps guarantees', () => {
  it('words a refusal by the guarantees it cannot hold', () => {
    expect(devopsGuaranteeProblem(['worktrees', 'grants'], 'why')).toBe(
      'DevOps needs its worktree protection, grant folders, which cannot be held here: why',
    );
  });

  it('refuses no role by name on another harness (the CEO runs its restricted profile, GWP-444)', () => {
    expect(HARNESS_REFUSED_ROLES).toEqual([]);
  });

  it('every DevOps refusal on a harness runtime names a guarantee, none is generic', () => {
    for (const runtime of CLI_HARNESS_RUNTIMES)
      for (const env of [{}, { harness: true }, { harness: false }]) {
        for (const role of [
          { roleKey: 'devops', permissions: perms() },
          { roleKey: 'ops', isDevops: true, permissions: perms() },
        ]) {
          const p = runtimeRoleProblem(runtime, role, env);
          if (p === null) continue;
          expect(namesAGuarantee(p)).toBe(true);
          expect(p).not.toMatch(/full workstation access/);
        }
        expect(namesAGuarantee(devopsUnboxedProblem(runtime, env))).toBe(true);
      }
  });

  it('a runtime without the safety box refuses DevOps with all three guarantees', () => {
    for (const runtime of CLI_HARNESS_RUNTIMES) {
      const g = RUNTIME_GUARANTEES[runtime];
      if (g?.devopsBox) continue;
      expect(devopsRuntimeProblem(runtime)).toMatch(
        /^DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: /,
      );
    }
  });

  it('allows DevOps on opencode, whose sessions the runner starts in its safety box', () => {
    expect(RUNTIME_GUARANTEES.opencode?.devopsBox).toBe(true);
    expect(runtimeRoleProblem('opencode', { roleKey: 'devops', permissions: perms() })).toBeNull();
    expect(runtimeRoleProblem('opencode', { roleKey: 'x', isDevops: true, permissions: perms() })).toBeNull();
    // an opencode session outside the box is still refused, naming all three
    expect(devopsUnboxedProblem('opencode')).toMatch(/approval ceiling, worktree protection, grant folders/);
  });

  it('allows DevOps where the safety box runs, before the permission checks', () => {
    const fake = 'fake-boxed';
    (RUNTIME_GUARANTEES as Record<string, unknown>)[fake] = {
      runtime: fake,
      label: 'the fake runtime',
      short: 'Fake',
      aomOnlyShell: false,
      browser: false,
      pathScopedWrites: false,
      devopsBox: true,
      devopsBoxNeedsHarness: true,
    };
    try {
      // the permission checks would refuse a browser role; DevOps's tools are fixed by the box
      const devops = { roleKey: 'devops', isDevops: true, permissions: { ...perms(), browser: true } };
      expect(runtimeRoleProblem(fake, devops)).toBeNull();
      expect(runtimeRoleProblem(fake, devops, { harness: true })).toBeNull();
      // in its own sandbox, not the runner's box: worktree protection and grant folders cannot be held
      const own = runtimeRoleProblem(fake, devops, { harness: false });
      expect(own).toMatch(/DevOps needs its worktree protection, grant folders/);
      expect(own).toMatch(/own sandbox/);
      // the CEO needs a shell limited to aom, which this runtime does not give (GWP-444)
      expect(runtimeRoleProblem(fake, { roleKey: 'ceo', permissions: perms() })).toMatch(
        /a shell limited to aom/,
      );
    } finally {
      delete (RUNTIME_GUARANTEES as Record<string, unknown>)[fake];
    }
  });

  it('Codex keeps its strict default (not the harness) for a caller that does not say', () => {
    expect(RUNTIME_GUARANTEES[CODEX_RUNTIME]?.devopsBoxNeedsHarness).toBe(true);
    expect(namesAGuarantee(codexRoleProblem({ roleKey: 'devops', permissions: perms() }))).toBe(true);
  });

  it('Claude Code and the mock do not judge DevOps', () => {
    expect(devopsRuntimeProblem('claude-code')).toBeNull();
    expect(
      runtimeRoleProblem('mock', { roleKey: 'devops', isDevops: true, permissions: perms() }),
    ).toBeNull();
  });
});

describe('DevOps on a Claude Code backend', () => {
  const devops = { roleKey: 'devops', isDevops: true };

  it('is not judged on a Claude model', () => {
    expect(claudeBackendRoleProblem('opus', devops)).toBeNull();
  });

  it('names the guarantees on a backend the safety box does not carry, never the owner login', () => {
    for (const model of ['bedrock:m', 'vertex:m', 'gateway:m']) {
      const backend = model.split(':')[0] as string;
      const p = claudeBackendRoleProblem(model, devops);
      if (DEVOPS_BOX_BACKENDS.includes(backend)) expect(p).toBeNull();
      else {
        expect(p).toMatch(/^DevOps needs its approval ceiling, worktree protection, grant folders/);
        expect(p).toContain(backend);
        expect(p).not.toMatch(/own Claude login/);
      }
    }
  });

  it('runs on a gateway (a local model too) and on Bedrock: the box carries their model calls', () => {
    expect(DEVOPS_BOX_BACKENDS).toEqual(['gateway', 'bedrock']);
    expect(claudeBackendRoleProblem('gateway:qwen3-coder', devops)).toBeNull();
    expect(claudeBackendRoleProblem('gateway:llama3.3:70b', { roleKey: 'devops' })).toBeNull();
    expect(
      claudeBackendRoleProblem('bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0', devops),
    ).toBeNull();
    expect(claudeBackendRoleProblem('bedrock:m', { roleKey: 'devops' })).toBeNull();
    expect(claudeBackendRoleProblem('vertex:m', devops)).toMatch(/cannot carry a vertex credential/);
  });

  it('on Bedrock: the inner and the outer box run, scans and release prep stay refused (as on a gateway)', () => {
    for (const work of ['box', 'outer'] as const) {
      expect(devopsWorkProblem('claude-code', 'bedrock:m', work)).toBeNull();
      expect(devopsWorkProblem('claude-code', 'gateway:m', work)).toBeNull();
      expect(devopsWorkProblem('claude-code', 'vertex:m', work)).toMatch(/cannot carry a vertex credential/);
    }
    for (const work of ['scan', 'prep'] as const) {
      const p = devopsWorkProblem('claude-code', 'bedrock:m', work);
      expect(p).toMatch(/^DevOps needs its approval ceiling, worktree protection, grant folders/);
      expect(p).toBe(devopsWorkProblem('claude-code', 'gateway:m', work));
    }
  });

  it('lets the CEO (GWP-444) and other roles through', () => {
    expect(claudeBackendRoleProblem('bedrock:m', { roleKey: 'ceo' })).toBeNull();
    expect(claudeBackendRoleProblem('gateway:m', { roleKey: 'builder' })).toBeNull();
  });
});
