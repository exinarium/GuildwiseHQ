import { describe, expect, it } from 'vitest';
import {
  CODEX_RUNTIME,
  claudeBackendRoleProblem,
  codexRoleProblem,
  GEMINI_RUNTIME,
  isPathLimitedEdit,
  OPENCODE_RUNTIME,
  pathLimitedEditRefusal,
  runtimeAllowsRole,
  runtimeRoleProblem,
} from '../src/index.ts';

const perms = (over = {}) => ({
  allowedTools: ['read', 'edit', 'shell'],
  writableGlobs: null as string[] | null,
  browser: false,
  ...over,
});
const architect = { roleKey: 'architect', permissions: perms({ writableGlobs: ['docs/**', '**/*.md'] }) };
const writer = { roleKey: 'writer', permissions: perms({ writableGlobs: ['docs/**', '*.md', '**/*.md'] }) };
const custom = { roleKey: 'translator', permissions: perms({ writableGlobs: ['i18n/**'] }) };
const VENDORS = /codex|gemini|opencode|claude|openai|anthropic/i;

describe('path-limited edit on every runtime', () => {
  it('isPathLimitedEdit: edit with a write scope, not the tester, not a browser role', () => {
    expect(isPathLimitedEdit(architect)).toBe(true);
    expect(isPathLimitedEdit(writer)).toBe(true);
    expect(isPathLimitedEdit(custom)).toBe(true);
    expect(isPathLimitedEdit({ roleKey: 'builder', permissions: perms() })).toBe(false);
    expect(
      isPathLimitedEdit({
        roleKey: 'reviewer',
        permissions: perms({ allowedTools: ['read'], writableGlobs: ['docs/**'] }),
      }),
    ).toBe(false);
    expect(isPathLimitedEdit({ roleKey: 'tester', permissions: perms({ writableGlobs: ['e2e/**'] }) })).toBe(
      false,
    );
    expect(
      isPathLimitedEdit({ roleKey: 'x', permissions: perms({ writableGlobs: ['e2e/**'], browser: true }) }),
    ).toBe(false);
  });

  for (const runtime of [CODEX_RUNTIME, GEMINI_RUNTIME, OPENCODE_RUNTIME]) {
    it(`${runtime}: architect, writer and a custom path-limited role are offered (hiring passes no environment)`, () => {
      for (const r of [architect, writer, custom]) {
        expect(runtimeRoleProblem(runtime, r)).toBeNull();
        expect(runtimeRoleProblem(runtime, r, { harness: true })).toBeNull();
        expect(runtimeAllowsRole(runtime, r)).toBe(true);
      }
    });
  }

  it("Codex outside the runner's sandbox: refused, naming the guarantee and not the vendor", () => {
    for (const r of [architect, writer]) {
      const p = runtimeRoleProblem(CODEX_RUNTIME, r, { harness: false });
      expect(p).toMatch(/^path-limited edit cannot be enforced on this workstation: /);
      expect(p).not.toMatch(VENDORS);
      expect(codexRoleProblem(r)).toBe(p);
      expect(codexRoleProblem(r, { harness: true })).toBeNull();
    }
  });

  it('the refusal text names the guarantee and the reason', () => {
    expect(pathLimitedEditRefusal('no bwrap')).toBe(
      'path-limited edit cannot be enforced on this workstation: no bwrap',
    );
  });

  it('other roles keep their answers', () => {
    for (const runtime of [CODEX_RUNTIME, GEMINI_RUNTIME, OPENCODE_RUNTIME]) {
      expect(runtimeRoleProblem(runtime, { roleKey: 'devops', permissions: perms() })).toMatch(/guard/);
      expect(runtimeRoleProblem(runtime, { roleKey: 'ceo', permissions: perms() })).toMatch(/guard/);
      expect(
        runtimeRoleProblem(runtime, {
          roleKey: 'tester',
          permissions: perms({ writableGlobs: ['e2e/**'], browser: true }),
        }),
      ).toMatch(/browsers/);
      expect(runtimeRoleProblem(runtime, { roleKey: 'builder', permissions: perms() })).toBeNull();
    }
    // a tester without a browser keeps the old write-scope rule (only Codex outside the harness differs nowhere else)
    expect(
      runtimeRoleProblem(GEMINI_RUNTIME, {
        roleKey: 'tester',
        permissions: perms({ writableGlobs: ['e2e/**'] }),
      }),
    ).toBeNull();
  });

  it('Claude Code backends accept the architect and the writer (a gateway with a local model included)', () => {
    for (const model of [
      'gateway:qwen3-coder',
      'gateway:llama3.3:70b',
      'bedrock:claude-x',
      'vertex:claude-x',
    ]) {
      expect(claudeBackendRoleProblem(model, architect)).toBeNull();
      expect(claudeBackendRoleProblem(model, writer)).toBeNull();
    }
    expect(claudeBackendRoleProblem('gateway:qwen3-coder', { roleKey: 'devops' })).toMatch(/devops/);
  });
});
