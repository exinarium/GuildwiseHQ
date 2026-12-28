import { describe, expect, it } from 'vitest';
import {
  CLI_HARNESS_RUNTIMES,
  CODEX_DEVOPS_PROVEN_VERSIONS,
  CODEX_DEVOPS_TOOL_FORM_REFUSED,
  CODEX_RUNTIME,
  claudeBackendRoleProblem,
  codexRoleProblem,
  DEVOPS_BOX_BACKENDS,
  DEVOPS_GUARANTEES,
  DIRECT_RUNTIME,
  DIRECT_RUNTIME_ROLE_TEXT,
  devopsGuaranteeProblem,
  devopsHomeRuntimeProblem,
  devopsPrepInBox,
  devopsRuntimeProblem,
  devopsScanInBox,
  devopsUnboxedProblem,
  devopsVersionProblem,
  devopsWorkProblem,
  isDevopsRole,
  ROLE_GUARANTEE_TEXT,
  RUNTIME_GUARANTEES,
  runtimeRoleProblem,
  runtimeRoleRefusal,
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

  it('isDevopsRole: the one spelling of the DevOps identity', () => {
    expect(isDevopsRole({ roleKey: 'devops' })).toBe(true);
    expect(isDevopsRole({ roleKey: 'ops', isDevops: true })).toBe(true);
    expect(isDevopsRole({ roleKey: 'ops', isDevops: false })).toBe(false);
    expect(isDevopsRole({ roleKey: 'builder' })).toBe(false);
  });

  it('no DevOps guarantee text says "full workstation access" (GWP-519)', () => {
    expect(ROLE_GUARANTEE_TEXT.own_guard).not.toMatch(/full workstation access/);
    expect(
      runtimeRoleRefusal('codex', { roleKey: 'devops', permissions: perms() }, { harness: false })?.guarantee,
    ).toBe('own_guard');
  });

  it('devopsHomeRuntimeProblem: the model-only runtime never, any other runtime as devopsRuntimeProblem says', () => {
    expect(devopsHomeRuntimeProblem(DIRECT_RUNTIME)).toBe(DIRECT_RUNTIME_ROLE_TEXT);
    expect(devopsHomeRuntimeProblem(DIRECT_RUNTIME, { harness: true })).toBe(DIRECT_RUNTIME_ROLE_TEXT);
    for (const runtime of ['claude-code', 'mock', 'gemini', 'opencode', 'unknown-cli'])
      expect(devopsHomeRuntimeProblem(runtime)).toBeNull();
    expect(devopsHomeRuntimeProblem(CODEX_RUNTIME)).toBe(devopsRuntimeProblem(CODEX_RUNTIME));
    const codexOwnSandbox = devopsRuntimeProblem(CODEX_RUNTIME, { harness: false });
    expect(codexOwnSandbox).not.toBeNull();
    expect(devopsHomeRuntimeProblem(CODEX_RUNTIME, { harness: false })).toBe(codexOwnSandbox);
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
      // in its own sandbox, not the runner's box: none of the three can be held (no box, no command guard)
      const own = runtimeRoleProblem(fake, devops, { harness: false });
      expect(own).toMatch(/DevOps needs its approval ceiling, worktree protection, grant folders/);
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

  it('runs on a gateway (a local model too), on Bedrock and on Vertex AI: the box carries their model calls', () => {
    expect(DEVOPS_BOX_BACKENDS).toEqual(['gateway', 'bedrock', 'vertex']);
    expect(claudeBackendRoleProblem('gateway:qwen3-coder', devops)).toBeNull();
    expect(claudeBackendRoleProblem('gateway:llama3.3:70b', { roleKey: 'devops' })).toBeNull();
    expect(
      claudeBackendRoleProblem('bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0', devops),
    ).toBeNull();
    expect(claudeBackendRoleProblem('bedrock:m', { roleKey: 'devops' })).toBeNull();
    expect(claudeBackendRoleProblem('vertex:claude-sonnet-4-6', devops)).toBeNull();
    expect(claudeBackendRoleProblem('vertex:claude-haiku-4-5@20251001', { roleKey: 'devops' })).toBeNull();
  });

  it('on Bedrock and Vertex AI: the inner and the outer box and release prep run, scans stay refused (as on a gateway)', () => {
    for (const work of ['box', 'outer', 'prep'] as const) {
      expect(devopsWorkProblem('claude-code', 'bedrock:m', work)).toBeNull();
      expect(devopsWorkProblem('claude-code', 'gateway:m', work)).toBeNull();
      expect(devopsWorkProblem('claude-code', 'vertex:m', work)).toBeNull();
    }
    for (const work of ['scan'] as const) {
      const p = devopsWorkProblem('claude-code', 'bedrock:m', work);
      expect(p).toMatch(/^DevOps needs its approval ceiling, worktree protection, grant folders/);
      expect(p).toBe(devopsWorkProblem('claude-code', 'gateway:m', work));
      expect(devopsWorkProblem('claude-code', 'vertex:m', work)).toBe(p);
    }
  });

  it('lets the CEO (GWP-444) and other roles through', () => {
    expect(claudeBackendRoleProblem('bedrock:m', { roleKey: 'ceo' })).toBeNull();
    expect(claudeBackendRoleProblem('gateway:m', { roleKey: 'builder' })).toBeNull();
  });
});

describe('GWP-519: DevOps work per runtime and backend', () => {
  const WORKS = ['box', 'outer', 'scan', 'prep'] as const;

  it('opencode: the inner and the outer box (the guard shell), a scan in the inner box and release prep in the outer box', () => {
    expect(RUNTIME_GUARANTEES.opencode?.devopsGuardShell).toBe(true);
    expect(devopsWorkProblem('opencode', 'qwen3', 'box')).toBeNull();
    expect(devopsWorkProblem('opencode', 'qwen3', 'outer')).toBeNull();
    expect(devopsWorkProblem('opencode', 'qwen3', 'outer', { harness: true })).toBeNull();
    expect(devopsWorkProblem('opencode', 'qwen3', 'scan')).toBeNull();
    expect(devopsWorkProblem('opencode', 'qwen3', 'scan', { harness: true })).toBeNull();
    expect(devopsWorkProblem('opencode', 'qwen3', 'prep')).toBeNull();
    expect(devopsWorkProblem('opencode', 'qwen3', 'prep', { harness: true })).toBeNull();
  });

  it('opencode release prep where the guard shell cannot run: refused naming the approval ceiling, release prep and the reason', () => {
    const env = { guardShellMissing: 'no bash on this computer that the guard shell can cover' };
    const p = devopsWorkProblem('opencode', 'qwen3', 'prep', env);
    expect(p).toMatch(/^DevOps needs its approval ceiling, which cannot be held here: /);
    expect(p).toContain('release prep needs');
    expect(p).toContain('no bash on this computer that the guard shell can cover');
  });

  it('the outer-box texts are unchanged by release prep', () => {
    const env = { guardShellMissing: 'no bash here' };
    expect(devopsWorkProblem('opencode', 'qwen3', 'outer', env)).toBe(
      "DevOps needs its approval ceiling, which cannot be held here: the Guildwise app's command guard cannot be put in front of opencode's shell on this computer (no bash here), which work outside the inner safety box needs",
    );
  });

  it('devopsPrepInBox: opencode, the Gemini CLI and Codex run release prep in their outer box (GWP-576)', () => {
    for (const r of ['opencode', 'gemini', 'codex']) expect(devopsPrepInBox(r)).toBe(true);
    for (const r of ['claude-code', 'mock', 'unknown']) expect(devopsPrepInBox(r)).toBe(false);
  });

  it('opencode on a workstation where the guard shell cannot run: the outer box is refused, naming the approval ceiling and the reason', () => {
    const env = { guardShellMissing: 'no bash on this computer that the guard shell can cover' };
    const p = devopsWorkProblem('opencode', 'qwen3', 'outer', env);
    expect(p).toMatch(/^DevOps needs its approval ceiling, which cannot be held here: /);
    expect(p).toContain('no bash on this computer that the guard shell can cover');
    expect(p).not.toMatch(/devops-outside/);
    // the inner box does not need the guard shell
    expect(devopsWorkProblem('opencode', 'qwen3', 'box', env)).toBeNull();
  });

  it('opencode scan where the guard shell cannot run: refused naming the approval ceiling, the scan and the reason', () => {
    const env = { guardShellMissing: 'no bash on this computer that the guard shell can cover' };
    const p = devopsWorkProblem('opencode', 'qwen3', 'scan', env);
    expect(p).toMatch(/^DevOps needs its approval ceiling, which cannot be held here: /);
    expect(p).toContain('a read-only scan needs');
    expect(p).toContain('no bash on this computer that the guard shell can cover');
    // release prep is refused the same way (it needs the guard shell too)
    expect(devopsWorkProblem('opencode', 'qwen3', 'prep', env)).toMatch(/release prep needs/);
  });

  it('devopsScanInBox: opencode, the Gemini CLI and Codex run their scans in the inner box (GWP-576)', () => {
    for (const r of ['opencode', 'gemini', 'codex']) expect(devopsScanInBox(r)).toBe(true);
    for (const r of ['claude-code', 'mock', 'unknown']) expect(devopsScanInBox(r)).toBe(false);
  });

  it('GWP-576: Gemini in the harness sandbox: the inner and the outer box, scans and release prep; refused only where the guard shell is missing', () => {
    expect(RUNTIME_GUARANTEES.gemini?.devopsBox).toBe(true);
    expect(RUNTIME_GUARANTEES.gemini?.devopsGuardShell).toBe(true);
    expect(RUNTIME_GUARANTEES.codex?.devopsBox).toBe(true);
    expect(RUNTIME_GUARANTEES.codex?.devopsGuardShell).toBe(true);
    for (const [runtime, env] of [
      ['gemini', {}],
      ['gemini', { harness: true }],
    ] as const) {
      expect(devopsRuntimeProblem(runtime, env)).toBeNull();
      expect(devopsWorkProblem(runtime, 'm', 'box', env)).toBeNull();
      expect(devopsWorkProblem(runtime, 'm', 'outer', env)).toBeNull();
      expect(devopsWorkProblem(runtime, 'm', 'scan', env)).toBeNull();
      expect(devopsWorkProblem(runtime, 'm', 'prep', env)).toBeNull();
      const why = 'it has not yet been checked that every command goes through the guard shell';
      const missing = { ...env, guardShellMissing: why };
      for (const w of ['outer', 'scan', 'prep'] as const) {
        const p = devopsWorkProblem(runtime, 'm', w, missing);
        expect(p).toMatch(/^DevOps needs its approval ceiling, which cannot be held here: /);
        expect(p).toContain(why);
      }
      expect(devopsWorkProblem(runtime, 'm', 'box', missing)).toBeNull();
    }
  });

  it('GWP-650: Codex runs DevOps only on the proven versions 0.163.0 and 0.180.0, exact match', () => {
    expect(CODEX_DEVOPS_PROVEN_VERSIONS).toEqual(['0.163.0', '0.180.0']);
    expect(RUNTIME_GUARANTEES.codex?.devopsBoxRefused).toBeUndefined();
    expect(RUNTIME_GUARANTEES.codex?.devopsProvenVersions).toBe(CODEX_DEVOPS_PROVEN_VERSIONS);
    const devops = { roleKey: 'devops', permissions: perms() };
    for (const v of ['0.163.0', '0.180.0']) {
      const env = { harness: true, runtimeVersion: v };
      expect(devopsRuntimeProblem('codex', env)).toBeNull();
      for (const work of WORKS) expect(devopsWorkProblem('codex', 'm', work, env)).toBeNull();
      expect(runtimeRoleProblem('codex', devops, env)).toBeNull();
      expect(devopsHomeRuntimeProblem('codex', { runtimeVersion: v })).toBeNull();
    }
  });

  it('GWP-650: any other Codex version is refused, naming the installed version and both proven ones', () => {
    const head =
      'DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: ';
    const tail =
      ", but DevOps runs only on Codex 0.163.0 and 0.180.0, the versions proven to send every command through the Guildwise app's guard: install one of them or pick another runtime for the DevOps engineer";
    for (const v of ['0.162.0', '0.170.0', '0.181.0', '0.163.0-alpha.1', '1.0.0']) {
      const env = { harness: true, runtimeVersion: v };
      const want = `${head}Codex ${v} is installed here${tail}`;
      expect(devopsRuntimeProblem('codex', env)).toBe(want);
      for (const work of WORKS) expect(devopsWorkProblem('codex', 'm', work, env)).toBe(want);
      expect(devopsUnboxedProblem('codex', env)).toBe(want);
      expect(runtimeRoleProblem('codex', { roleKey: 'devops', permissions: perms() }, env)).toBe(want);
    }
  });

  it('GWP-650: an unreadable or odd Codex version is refused as unknown, never echoed raw', () => {
    const unknown =
      "DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: the Codex version here is unknown (the Guildwise app could not read it), but DevOps runs only on Codex 0.163.0 and 0.180.0, the versions proven to send every command through the Guildwise app's guard: install one of them or pick another runtime for the DevOps engineer";
    for (const v of [
      null,
      '',
      'unknown',
      'blocked',
      '1',
      '0.163',
      ' 0.163.0',
      '0.163.0 ',
      '0.1.0; rm -rf /',
      'x'.repeat(5000),
    ])
      expect(devopsRuntimeProblem('codex', { harness: true, runtimeVersion: v })).toBe(unknown);
    expect(devopsHomeRuntimeProblem('codex', { runtimeVersion: null })).toBe(unknown);
  });

  it('GWP-650: without a version (the caller does not know) the version rule is not applied; the sandbox rule still is', () => {
    expect(devopsRuntimeProblem('codex', {})).toBeNull();
    expect(devopsRuntimeProblem('codex', { harness: true })).toBeNull();
    expect(devopsRuntimeProblem('codex', { harness: false, runtimeVersion: '0.163.0' })).toMatch(
      /Codex runs in its own sandbox on this computer/,
    );
  });

  it('GWP-650: devopsVersionProblem matches exact versions only and the other runtimes ignore any version', () => {
    expect(devopsVersionProblem('X', ['1.2.3'], '1.2.3')).toBeNull();
    expect(devopsVersionProblem('X', ['1.2.3'], '1.2.30')).toMatch(
      /^X 1\.2\.30 is installed here, but DevOps runs only on X 1\.2\.3,/,
    );
    expect(devopsVersionProblem('X', ['1.2.3'], '1.2')).toMatch(/^the X version here is unknown/);
    for (const r of ['gemini', 'opencode', 'claude-code'])
      for (const v of [null, '0.1.0', 'unknown'])
        expect(devopsRuntimeProblem(r, { harness: true, runtimeVersion: v })).toBeNull();
    for (const r of ['gemini', 'opencode'])
      expect(RUNTIME_GUARANTEES[r]?.devopsProvenVersions).toBeUndefined();
  });

  it('GWP-650: the tool-form refusal describes a refused call, not an unreadable form', () => {
    expect(CODEX_DEVOPS_TOOL_FORM_REFUSED).not.toMatch(/cannot read|use Claude Code/);
    expect(CODEX_DEVOPS_TOOL_FORM_REFUSED).toMatch(/refused a Codex tool call.*did not run/);
  });

  it('Codex in its own sandbox refuses every kind of DevOps work, naming all three, the reason and the way out', () => {
    const own = devopsRuntimeProblem('codex', { harness: false });
    expect(own).toBe(
      'DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: Codex runs in its own sandbox on this computer, where the Guildwise app cannot put its safety box and command guard around it: set the Guildwise app to use its own private space for Codex (runtimes.codex.sandbox "harness", Linux and WSL2) or pick another runtime for the DevOps engineer',
    );
    for (const work of WORKS) expect(devopsWorkProblem('codex', 'm', work, { harness: false })).toBe(own);
    expect(devopsUnboxedProblem('codex', { harness: false })).toBe(own);
    expect(runtimeRoleProblem('codex', { roleKey: 'devops', permissions: perms() }, { harness: false })).toBe(
      own,
    );
  });

  it('Gemini where the guard shell cannot run: the outer box is refused naming the reason, the inner box runs', () => {
    const env = { harness: true, guardShellMissing: 'no bash here' };
    for (const runtime of ['gemini']) {
      const p = devopsWorkProblem(runtime, 'm', 'outer', env);
      expect(p).toMatch(/^DevOps needs its approval ceiling, which cannot be held here: /);
      expect(p).toContain('no bash here');
      expect(devopsWorkProblem(runtime, 'm', 'box', env)).toBeNull();
    }
  });

  it('an unboxed DevOps session on Gemini is still refused, naming all three', () => {
    expect(devopsUnboxedProblem('gemini')).toMatch(
      /approval ceiling, worktree protection, grant folders.*Gemini CLI session would run outside/,
    );
  });

  it('Claude Code: a Claude model does all; a gateway, Bedrock and Vertex AI the inner and outer box and release prep', () => {
    for (const work of WORKS) expect(devopsWorkProblem('claude-code', 'sonnet', work)).toBeNull();
    for (const m of ['gateway:qwen3', 'bedrock:x', 'vertex:x']) {
      expect(devopsWorkProblem('claude-code', m, 'box')).toBeNull();
      expect(devopsWorkProblem('claude-code', m, 'outer')).toBeNull();
      expect(devopsWorkProblem('claude-code', m, 'scan')).toMatch(/grant folders/);
      expect(devopsWorkProblem('claude-code', m, 'prep')).toBeNull();
    }
  });
});
