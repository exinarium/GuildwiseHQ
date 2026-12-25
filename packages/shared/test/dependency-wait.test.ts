import { describe, expect, it } from 'vitest';
import { dependencyWaitLineText, dependencyWaitText, elapsedText } from '../src/cards/dependency-wait.ts';

describe('dependency wait text', () => {
  const now = new Date('2026-12-24T16:07:00Z');
  it('names each dependency, its kind, what is awaited and since when', () => {
    const text = dependencyWaitText(
      {
        since: '2026-12-24T14:02:00Z',
        on: [
          {
            cardId: crypto.randomUUID(),
            ref: 'GWP-1',
            title: 'a',
            kind: 'code',
            awaited: 'review',
            since: '2026-12-24T14:02:00Z',
          },
          {
            cardId: crypto.randomUUID(),
            ref: 'GWP-2',
            title: 'b',
            kind: 'order',
            awaited: 'landed',
            since: '2026-12-24T14:02:00Z',
          },
        ],
      },
      now,
    );
    expect(text).toBe(
      'Waiting for GWP-1 to pass review (needs the code); GWP-2 to land before it merges (only the order), since 2026-12-24 14:02 UTC (2 h 5 min). It moves on its own when the wait ends or the order is removed.',
    );
  });
  it("says a cancelled dependency waits for Ada's decision", () => {
    expect(dependencyWaitLineText({ ref: 'GWP-3', kind: 'code', awaited: 'decision' })).toBe(
      'a decision on cancelled GWP-3 (Ada decides)',
    );
    expect(dependencyWaitLineText({ ref: 'GWP-3', kind: 'code', awaited: 'update' })).toContain('GWP-3');
    expect(dependencyWaitLineText({ ref: 'GWP-3', kind: 'code', awaited: 'landed' })).toBe(
      'GWP-3 to land (needs the code)',
    );
  });
  it('says the owner decides once the rebuild of the branch failed', () => {
    expect(
      dependencyWaitLineText({ ref: 'GWP-3', kind: 'code', awaited: 'decision', rebuildFailed: true }),
    ).toBe('a decision on cancelled GWP-3 (the branch rebuild failed; the owner decides)');
  });
  it('names the cancelled card as the base card the branch is built on', () => {
    expect(dependencyWaitLineText({ ref: 'GWP-3', kind: 'code', awaited: 'decision', builtOn: true })).toBe(
      'a decision on GWP-3: the base card was cancelled (this branch is built on it; Ada decides)',
    );
    expect(
      dependencyWaitLineText({
        ref: 'GWP-3',
        kind: 'code',
        awaited: 'decision',
        builtOn: true,
        rebuildFailed: true,
      }),
    ).toBe(
      'a decision on GWP-3: the base card was cancelled (this branch is built on it; the branch rebuild failed; the owner decides)',
    );
  });

  it('elapsed time', () => {
    expect(elapsedText('2026-12-24T16:06:30Z', now)).toBe('under a minute');
    expect(elapsedText('2026-12-24T15:55:00Z', now)).toBe('12 min');
    expect(elapsedText('2026-12-24T14:07:00Z', now)).toBe('2 h');
    expect(elapsedText('2026-12-20T16:07:00Z', now)).toBe('4 days');
  });
});
