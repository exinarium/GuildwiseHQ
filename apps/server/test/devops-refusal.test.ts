import { describe, expect, it } from 'vitest';
import { refusedWorkOf, runtimeRefusalOf, runtimeRefusalText } from '../src/commands/devops-refusal.ts';

describe('runtimeRefusalOf', () => {
  it.each([
    ['runtime_role_refused: opencode cannot hold it', 'opencode cannot hold it'],
    ['Shift could not start: runtime_role_refused: opencode cannot hold it', 'opencode cannot hold it'],
    ['codex_role_refused: codex cannot hold it', 'codex cannot hold it'],
    ['Shift could not start: codex_role_refused: codex cannot hold it', 'codex cannot hold it'],
    ['  RUNTIME_ROLE_REFUSED:   spaced  ', 'spaced'],
  ])('reads the reason of %s', (detail, why) => {
    expect(runtimeRefusalOf({ reason: 'internal', detail })).toBe(why);
  });

  it('an empty reason still counts as a refusal', () => {
    expect(runtimeRefusalOf({ reason: 'internal', detail: 'runtime_role_refused:' })).toBe(
      'the DevOps runtime cannot do this work',
    );
  });

  it.each([
    [{ reason: 'internal', detail: 'Shift could not start: spawn ENOENT' }],
    [{ reason: 'internal', detail: 'box failed: see runtime_role_refused: in the log' }],
    [{ reason: 'internal' }],
    [{ reason: 'devops_blocked', detail: 'runtime_role_refused: x' }],
    [{ reason: 'internal', detail: 'runtime_role_refused: x', refusedLocally: true }],
  ])('anything else is not a runtime refusal: %o', (msg) => {
    expect(runtimeRefusalOf(msg)).toBeNull();
  });

  it('caps the reason at 2000 characters', () => {
    expect(
      runtimeRefusalOf({ reason: 'internal', detail: `runtime_role_refused: ${'x'.repeat(3000)}` }),
    ).toHaveLength(2000);
  });
});

describe('refusedWorkOf', () => {
  it.each([
    [{ hygiene: { repos: [] } }, 'a repository hygiene run'],
    [{ context: { requestKind: 'run_scan' } }, 'a read-only scan'],
    [{ context: { requestKind: 'deploy_scan' } }, 'a read-only scan'],
    [{ context: { requestKind: 'run' } }, 'setting up a run'],
    [{ context: { requestKind: 'recipe' } }, 'a run recipe'],
    [{ origin: 'conflict', context: null }, 'a merge conflict resolution'],
    [{ context: null }, 'this DevOps request'],
  ])('%o: %s', (req, what) => {
    expect(refusedWorkOf(req)).toBe(what);
  });
});

describe('runtimeRefusalText', () => {
  it('names the runtime, the work and why, and says how to act', () => {
    const text = runtimeRefusalText({
      runtime: 'opencode',
      what: 'a read-only scan',
      why: 'use Claude Code for it.',
    });
    expect(text).toContain('DevOps on opencode cannot do a read-only scan: use Claude Code for it. ');
    expect(text).toContain('will not be offered again');
    expect(text).toContain('press Retry');
  });
});
