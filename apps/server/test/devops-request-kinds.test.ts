import { DEVOPS_REQUEST_KINDS } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { notNeededRefusal } from '../src/commands/devops.ts';
import { refusedWorkKind, refusedWorkOf } from '../src/commands/devops-refusal.ts';

// Every reader of `context.requestKind` handles every kind on purpose; a kind this version does not know keeps the
// old default.

const req = (requestKind: unknown, over: Record<string, unknown> = {}) => ({
  context: { requestKind },
  origin: null,
  hygiene: null,
  ...over,
});

describe('the readers of the DevOps request kind', () => {
  it.each([
    ['run', 'setting up a run', 'box', null],
    ['recipe', 'a run recipe', 'box', null],
    ['run_scan', 'a read-only scan', 'scan', 'scan'],
    ['deploy_scan', 'a read-only scan', 'scan', 'scan'],
    ['bootstrap', 'looking at a failed Start the project step', 'box', null],
  ] as const)('%s', (kind, work, workKind, notNeeded) => {
    expect(refusedWorkOf(req(kind))).toBe(work);
    expect(refusedWorkKind(req(kind))).toBe(workKind);
    const refusal = notNeededRefusal(req(kind), kind, false);
    if (notNeeded) expect(refusal).toContain(`(${notNeeded})`);
    else expect(refusal).toBeNull();
  });

  it('covers every kind', () => {
    expect([...DEVOPS_REQUEST_KINDS].sort()).toEqual([
      'bootstrap',
      'deploy_scan',
      'recipe',
      'run',
      'run_scan',
    ]);
  });

  it('keeps the old defaults for no kind and an unknown one', () => {
    for (const kind of [undefined, 'future_kind']) {
      expect(refusedWorkOf(req(kind))).toBe('this DevOps request');
      expect(refusedWorkOf(req(kind, { origin: 'conflict' }))).toBe('a merge conflict resolution');
      expect(refusedWorkKind(req(kind))).toBe('box');
      expect(notNeededRefusal(req(kind), kind as string | undefined, false)).toBeNull();
    }
  });

  it('keeps hygiene, conflict and a run environment ahead of the kind', () => {
    expect(refusedWorkOf(req('bootstrap', { hygiene: { repos: [] } }))).toBe('a repository hygiene run');
    expect(notNeededRefusal(req('bootstrap', { origin: 'conflict' }), 'bootstrap', false)).toContain(
      'merge conflict',
    );
    expect(notNeededRefusal(req('bootstrap'), 'bootstrap', true)).toContain('run environment');
  });
});
