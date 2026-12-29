import { describe, expect, it } from 'vitest';
import {
  BUSINESS_PERMISSIONS,
  CODEX_RUNTIME,
  claudeBackendRoleProblem,
  codexRoleProblem,
  GEMINI_RUNTIME,
  isPathLimitedEdit,
  OPENCODE_RUNTIME,
  OS_WRITE_LIMIT_MISSING_REASON,
  pathLimitedEditRefusal,
  runtimeAllowsRole,
  runtimeRoleProblem,
  runtimeRoleRefusal,
} from '../src/index.ts';

const perms = (over = {}) => ({
  allowedTools: ['read', 'edit', 'shell'],
  writableGlobs: null as string[] | null,
  browser: false,
  ...over,
});
const architect = { roleKey: 'architect', permissions: perms({ writableGlobs: ['docs/**', '**/*.md'] }) };
const writer = { roleKey: 'writer', permissions: perms({ writableGlobs: ['docs/**', '*.md', '**/*.md'] }) };
const business = { roleKey: 'marketer', permissions: BUSINESS_PERMISSIONS };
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
      expect(p).toMatch(/^path-limited edit cannot be enforced on this computer: /);
      expect(p).not.toMatch(VENDORS);
      expect(codexRoleProblem(r)).toBe(p);
      expect(codexRoleProblem(r, { harness: true })).toBeNull();
    }
  });

  it('the refusal text names the guarantee and the reason', () => {
    expect(pathLimitedEditRefusal('no bwrap')).toBe(
      'path-limited edit cannot be enforced on this computer: no bwrap',
    );
  });

  it('other roles keep their answers', () => {
    expect(runtimeRoleProblem(OPENCODE_RUNTIME, { roleKey: 'devops', permissions: perms() })).toBeNull();
    for (const runtime of [CODEX_RUNTIME, GEMINI_RUNTIME, OPENCODE_RUNTIME]) {
      // GWP-509: DevOps runs in the Guildwise app's safety box on every harness runtime (Codex: not in its own sandbox); GWP-650: Codex
      // only on a proven version (the version rule applies where the version is known)
      const devops = runtimeRoleProblem(runtime, { roleKey: 'devops', permissions: perms() });
      expect(devops).toBeNull();
      if (runtime === CODEX_RUNTIME)
        expect(
          runtimeRoleProblem(
            runtime,
            { roleKey: 'devops', permissions: perms() },
            { runtimeVersion: '0.170.0' },
          ),
        ).toMatch(/Codex 0\.170\.0 is installed here/);
      if (runtime === CODEX_RUNTIME)
        expect(
          runtimeRoleProblem(runtime, { roleKey: 'devops', permissions: perms() }, { harness: false }),
        ).toMatch(/approval ceiling, worktree protection, grant folders/);
      // GWP-444: the CEO runs its restricted profile (aom-only shell) on every harness runtime
      expect(runtimeRoleProblem(runtime, { roleKey: 'ceo', permissions: perms() })).toBeNull();
      expect(
        runtimeRoleProblem(runtime, {
          roleKey: 'tester',
          permissions: perms({ writableGlobs: ['e2e/**'], browser: true }),
        }),
      ).toBeNull();
      expect(runtimeRoleProblem(runtime, { roleKey: 'builder', permissions: perms() })).toBeNull();
    }
    // the tester's E2E scope is held by the commit guard; the business roles (edit, no write path) keep the refusal
    for (const runtime of [CODEX_RUNTIME, GEMINI_RUNTIME, OPENCODE_RUNTIME]) {
      expect(
        runtimeRoleProblem(runtime, { roleKey: 'tester', permissions: perms({ writableGlobs: ['e2e/**'] }) }),
      ).toBeNull();
      expect(runtimeRoleProblem(runtime, business)).toMatch(/may write only certain paths/);
      expect(runtimeRoleProblem(runtime, business, { harness: true })).toMatch(
        /may write only certain paths/,
      );
    }
  });

  it('a business role (edit, no write path) is not path-limited', () => {
    expect(isPathLimitedEdit(business)).toBe(false);
    expect(isPathLimitedEdit({ roleKey: 'x', permissions: perms({ writableGlobs: [] }) })).toBe(false);
  });

  it('macOS: the OS write limit decides (Seatbelt available: allowed; not available: refused on every runtime)', () => {
    // Codex in its own sandbox on macOS: the runner's Seatbelt box replaces it when it can start
    expect(codexRoleProblem(architect, { harness: false })).toMatch(/has not been proven/);
    expect(codexRoleProblem(architect, { harness: false, osWriteLimit: true })).toBeNull();
    expect(codexRoleProblem(writer, { harness: false, osWriteLimit: true })).toBeNull();
    for (const runtime of ['claude-code', CODEX_RUNTIME, GEMINI_RUNTIME, OPENCODE_RUNTIME]) {
      for (const role of [architect, writer, custom]) {
        const r = runtimeRoleRefusal(runtime, role, { harness: false, osWriteLimit: false });
        expect(r?.guarantee).toBe('path_scoped_writes');
        expect(r?.message).toBe(pathLimitedEditRefusal(OS_WRITE_LIMIT_MISSING_REASON));
        expect(r?.message).not.toMatch(VENDORS);
        expect(runtimeRoleProblem(runtime, role, { osWriteLimit: false })).toMatch(/Seatbelt on macOS/);
      }
      // other roles are not touched by the flag
      expect(
        runtimeRoleProblem(runtime, { roleKey: 'builder', permissions: perms() }, { osWriteLimit: false }),
      ).toBe(runtimeRoleProblem(runtime, { roleKey: 'builder', permissions: perms() }));
    }
    // the server and the web (no environment): unchanged, allowed
    expect(runtimeRoleProblem('claude-code', architect)).toBeNull();
    expect(runtimeRoleProblem(GEMINI_RUNTIME, writer)).toBeNull();
    expect(runtimeRoleProblem('claude-code', architect, { osWriteLimit: true })).toBeNull();
    // DevOps and the CEO keep their own rules
    expect(
      runtimeRoleProblem(
        'claude-code',
        { roleKey: 'devops', isDevops: true, permissions: perms() },
        { osWriteLimit: false },
      ),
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
    expect(claudeBackendRoleProblem('bedrock:claude-x', { roleKey: 'devops' })).toBeNull();
    expect(claudeBackendRoleProblem('vertex:claude-x', { roleKey: 'devops' })).toBeNull();
  });
});
