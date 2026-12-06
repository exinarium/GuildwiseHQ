import { E2E_CHANGE_PATHS_MAX, E2E_CHANGES_PER_CARD_MAX, type E2eChangeEntry } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  decideE2eRoute,
  namesPath,
  type RouteSources,
  routedEntriesProblem,
  routedNote,
} from '../src/shifts/e2e-change-route.ts';

const SPEC = 'e2e/combined/specs/d-quiet.spec.ts';
const GWP57 = `1. Remove the dead policy key.
- Delete \`allowDocker: true\` (line 62) from ${SPEC} and reword the comment on line 61.
- Other work in apps/server.`;

const src = (over: Partial<RouteSources> = {}): RouteSources => ({
  reviewComments: [],
  entries: [],
  e2eBasenames: new Map([['d-quiet.spec.ts', 1]]),
  ...over,
});

const entry = (paths: string[], status: E2eChangeEntry['status'] = 'open'): E2eChangeEntry => ({
  id: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  paths,
  change: 'drop the key',
  source: 'reviewer',
  at: '2026-12-05T00:00:00.000Z',
  status,
});

describe('namesPath', () => {
  it('needs a path boundary on both sides', () => {
    expect(namesPath(`see ${SPEC}:62`, SPEC)).toBe(true);
    expect(namesPath(`(${SPEC})`, SPEC)).toBe(true);
    expect(namesPath(`\`${SPEC}\`.`, SPEC)).toBe(true);
    expect(namesPath(`${SPEC}.bak`, SPEC)).toBe(false);
    expect(namesPath(`x/${SPEC}`, SPEC)).toBe(false);
    expect(namesPath(`${SPEC}x`, SPEC)).toBe(false);
  });
});

describe('decideE2eRoute', () => {
  it("routes GWP-57's case from the requirements, with the line as the change", () => {
    const d = decideE2eRoute([SPEC], src({ requirements: GWP57 }));
    expect(d.route).toBe(true);
    if (!d.route) return;
    expect(d.newEntries).toHaveLength(1);
    expect(d.newEntries[0]?.paths).toEqual([SPEC]);
    expect(d.newEntries[0]?.change).toBe(
      `Delete \`allowDocker: true\` (line 62) from ${SPEC} and reword the comment on line 61.`,
    );
    expect(d.newEntries[0]?.note).toContain("the card's requirements");
    expect(d.newEntries[0]?.note).toContain('builder_edited_e2e');
    expect(routedNote([SPEC], d)).toContain('left out of the branch');
  });

  it('matches path:line in a review comment and names the reviewer', () => {
    const d = decideE2eRoute(
      [SPEC],
      src({
        reviewComments: [
          {
            reviewerName: 'Ann',
            reasons: [],
            criteriaMissed: [],
            comments: `Please drop the key at ${SPEC}:62`,
            at: '2026-12-05T00:00:00.000Z',
          },
        ],
      }),
    );
    expect(d.route && d.newEntries[0]?.note).toContain('the review by Ann');
  });

  it('matches the acceptance criteria', () => {
    const d = decideE2eRoute([SPEC], src({ acceptanceCriteria: `- [ ] ${SPEC} no longer sets allowDocker` }));
    expect(d.route && d.newEntries[0]?.change).toBe(`${SPEC} no longer sets allowDocker`);
  });

  it('a basename routes only when it is unique among the E2E files', () => {
    const text = 'Remove allowDocker from d-quiet.spec.ts';
    expect(decideE2eRoute([SPEC], src({ requirements: text })).route).toBe(true);
    const ambiguous = src({ requirements: text, e2eBasenames: new Map([['d-quiet.spec.ts', 2]]) });
    expect(decideE2eRoute([SPEC], ambiguous)).toEqual({ route: false, unmatched: [SPEC] });
  });

  it('a path the card does not name is not routed', () => {
    expect(decideE2eRoute(['e2e/other.spec.ts'], src({ requirements: GWP57 }))).toEqual({
      route: false,
      unmatched: ['e2e/other.spec.ts'],
    });
  });

  it('all or nothing: one named path and one not routes nothing', () => {
    expect(decideE2eRoute([SPEC, 'e2e/other.spec.ts'], src({ requirements: GWP57 }))).toEqual({
      route: false,
      unmatched: ['e2e/other.spec.ts'],
    });
  });

  it('a path in an open entry needs no new entry; a resolved entry does not cover it', () => {
    const d = decideE2eRoute([SPEC], src({ entries: [entry([SPEC])] }));
    expect(d).toEqual({ route: true, newEntries: [], coveredByEntry: [SPEC] });
    expect(decideE2eRoute([SPEC], src({ entries: [entry([SPEC], 'made')] })).route).toBe(false);
  });

  it('no refused paths: nothing to route', () => {
    expect(decideE2eRoute([], src({ requirements: GWP57 })).route).toBe(false);
  });
});

describe('routedEntriesProblem (checked before any restore)', () => {
  const routed = (paths: string[], change = 'drop the key') => ({ paths, change, note: 'n' });
  const paths = (n: number) => Array.from({ length: n }, (_, i) => `e2e/s${i}.spec.ts`);

  it('accepts an entry with exactly the paths an entry holds, and no entries at all', () => {
    expect(routedEntriesProblem([routed(paths(E2E_CHANGE_PATHS_MAX))], 0)).toBeNull();
    expect(routedEntriesProblem([], E2E_CHANGES_PER_CARD_MAX)).toBeNull();
  });

  it('refuses one path too many, an empty change and a path that is too long', () => {
    expect(routedEntriesProblem([routed(paths(E2E_CHANGE_PATHS_MAX + 1))], 0)).toMatch(
      new RegExp(`names ${E2E_CHANGE_PATHS_MAX + 1} paths, more than ${E2E_CHANGE_PATHS_MAX} in one entry`),
    );
    expect(routedEntriesProblem([routed([SPEC], ' ')], 0)).toMatch(/is invalid/);
    expect(routedEntriesProblem([routed([`e2e/${'x'.repeat(300)}.spec.ts`])], 0)).toMatch(/is invalid/);
  });

  it("refuses entries that would pass the card's cap", () => {
    expect(routedEntriesProblem([routed([SPEC])], E2E_CHANGES_PER_CARD_MAX - 1)).toBeNull();
    expect(routedEntriesProblem([routed([SPEC])], E2E_CHANGES_PER_CARD_MAX)).toMatch(
      new RegExp(`the cap of ${E2E_CHANGES_PER_CARD_MAX}`),
    );
    const tooMany = Array.from({ length: E2E_CHANGES_PER_CARD_MAX + 1 }, (_, i) =>
      routed([`e2e/s${i}.spec.ts`]),
    );
    expect(routedEntriesProblem(tooMany, 0)).toMatch(new RegExp(`more than ${E2E_CHANGES_PER_CARD_MAX}`));
  });
});
