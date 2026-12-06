import { briefE2eChanges, E2E_CHANGES_PER_CARD_MAX, type E2eChangeEntry, openE2eChanges } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  appendE2eChange,
  e2eChangesOf,
  e2eResolvedEvents,
  e2eRetestEvents,
  reopenE2eChanges,
  resolveE2eChange,
  routedE2eChangeEvents,
} from '../src/commands/e2e-changes.ts';

const SPEC = 'e2e/combined/specs/d-quiet.spec.ts';
const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const B = '019e3f6a-7b1c-7a2d-8c3e-0123456789a2';
const TESTER = '019e3f6a-7b1c-7a2d-8c3e-0123456789c1';
const entry = (id: string, over: Partial<E2eChangeEntry> = {}): E2eChangeEntry => ({
  id,
  paths: [SPEC],
  change: 'drop allowDocker',
  source: 'reviewer',
  at: '2026-12-05T00:00:00.000Z',
  status: 'open',
  ...over,
});
const card = (list: unknown[] = []) => ({
  id: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
  org_id: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
  project_id: '019e3f6a-7b1c-7a2d-8c3e-0123456789d3',
  ref: 'T-1',
  e2e_changes: list,
});
const types = (events: Array<{ event: { type: string } }>) => events.map((e) => e.event.type);

describe('E2E change projection helpers', () => {
  it('appends, deduplicating by id and by an equal open entry', () => {
    const one = appendE2eChange([], entry(A));
    expect(one).toHaveLength(1);
    expect(appendE2eChange(one, entry(A, { change: 'other' }))).toHaveLength(1);
    expect(appendE2eChange(one, entry(B))).toHaveLength(1);
    expect(appendE2eChange(one, entry(B, { change: 'something else' }))).toHaveLength(2);
    expect(appendE2eChange([entry(A, { status: 'made' })], entry(B))).toHaveLength(2);
  });

  it('resolves an entry as made with its commit or as not made with why', () => {
    const list = [entry(A), entry(B)];
    expect(resolveE2eChange(list, { entryId: A, made: true, commit: 'abc1234' })[0]).toMatchObject({
      status: 'made',
      commit: 'abc1234',
    });
    expect(resolveE2eChange(list, { entryId: B, made: false, why: 'gone' })[1]).toMatchObject({
      status: 'not_made',
      why: 'gone',
    });
  });

  it('reads the stored column, dropping invalid items', () => {
    expect(e2eChangesOf(card([entry(A), { nope: true }]))).toHaveLength(1);
    expect(e2eChangesOf({ e2e_changes: null })).toEqual([]);
  });
});

describe('routed entries (runner-composed comment)', () => {
  it('records refused_builder_handoff entries with the note; outside the E2E globs and duplicates are dropped', () => {
    const events = routedE2eChangeEvents(
      card([entry(A)]),
      [
        { paths: [SPEC], change: 'Delete allowDocker', note: 'Recorded automatically' },
        { paths: ['src/app.ts'], change: 'x', note: 'n' },
        { paths: [SPEC], change: 'drop allowDocker', note: 'n' },
      ],
      TESTER,
      ['e2e/**'],
    );
    expect(types(events)).toEqual(['E2eChangeRequired']);
    const payload = (events[0] as unknown as { event: { payload: { entry: E2eChangeEntry } } }).event.payload;
    expect(payload.entry).toMatchObject({
      source: 'refused_builder_handoff',
      note: 'Recorded automatically',
      paths: [SPEC],
      status: 'open',
    });
  });
});

describe("the tester's results", () => {
  it('resolve open entries and post one thread line each', () => {
    const events = e2eResolvedEvents(
      card([entry(A), entry(B, { paths: ['e2e/b.spec.ts'], change: 'y' })]),
      {
        commands: [],
        summary: 's',
        outputExcerpt: '',
        e2eChanges: [
          { entryId: A, made: true, commit: 'abcdef1234' },
          { entryId: B, made: false, why: 'the spec was removed' },
        ],
      },
      TESTER,
    );
    expect(types(events)).toEqual([
      'E2eChangeResolved',
      'ThreadMessagePosted',
      'E2eChangeResolved',
      'ThreadMessagePosted',
    ]);
    const bodies = events
      .filter((e) => e.event.type === 'ThreadMessagePosted')
      .map((e) => (e.event as { payload: { body: string } }).payload.body);
    expect(bodies).toEqual([
      `E2E change 1 (${SPEC}): made in abcdef1`,
      'E2E change 2 (e2e/b.spec.ts): not made: the spec was removed',
    ]);
  });

  it('ignore unknown and already resolved entries', () => {
    const events = e2eResolvedEvents(
      card([entry(A, { status: 'made' })]),
      {
        commands: [],
        summary: 's',
        outputExcerpt: '',
        e2eChanges: [
          { entryId: A, made: true },
          { entryId: B, made: true },
        ],
      },
      TESTER,
    );
    expect(events).toEqual([]);
  });
});

const uid = (n: number) => `019e3f6a-7b1c-7a2d-8c3e-${String(n).padStart(12, '0')}`;
const statusAt = (i: number): E2eChangeEntry['status'] =>
  i % 3 === 0 ? 'open' : i % 3 === 1 ? 'made' : 'not_made';
const filled = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    entry(uid(i), { paths: [`e2e/s${i}.spec.ts`], change: `c${i}`, status: statusAt(i) }),
  );
const body = (e: { event: unknown }) => (e.event as { payload: { body: string } }).payload.body;

describe('the per-card cap on routed entries', () => {
  it('a card at the cap (stored entries, any status) records none and says so on the thread', () => {
    const list = filled(E2E_CHANGES_PER_CARD_MAX);
    expect(openE2eChanges(list).length).toBeLessThan(E2E_CHANGES_PER_CARD_MAX);
    const c = card(list);
    const events = routedE2eChangeEvents(c, [{ paths: [SPEC], change: 'new', note: 'n' }], TESTER, [
      'e2e/**',
    ]);
    expect(types(events)).toEqual(['ThreadMessagePosted']);
    expect(body(events[0]!)).toContain(`was not recorded`);
    expect(body(events[0]!)).toContain(`the most a card holds (${E2E_CHANGES_PER_CARD_MAX})`);
    expect(body(events[0]!)).toContain(SPEC);
    expect(e2eChangesOf(c)).toEqual(list);
  });

  it('a card one short of the cap records one entry and refuses the next', () => {
    const events = routedE2eChangeEvents(
      card(filled(E2E_CHANGES_PER_CARD_MAX - 1)),
      [
        { paths: ['e2e/a.spec.ts'], change: 'a', note: 'n' },
        { paths: ['e2e/b.spec.ts'], change: 'b', note: 'n' },
      ],
      TESTER,
      ['e2e/**'],
    );
    expect(types(events)).toEqual(['E2eChangeRequired', 'ThreadMessagePosted']);
    expect(body(events[1]!)).toMatch(/^E2E change for e2e\/b\.spec\.ts was not recorded/);
  });

  it('the brief and the store share one cap', () => {
    const over = filled(E2E_CHANGES_PER_CARD_MAX + 1);
    expect(briefE2eChanges(over)).toHaveLength(E2E_CHANGES_PER_CARD_MAX);
    expect(
      routedE2eChangeEvents(
        card(filled(E2E_CHANGES_PER_CARD_MAX)),
        [{ paths: [SPEC], change: 'x', note: 'n' }],
        TESTER,
        ['e2e/**'],
      ).map((e) => e.event.type),
    ).not.toContain('E2eChangeRequired');
  });
});

describe('a retest', () => {
  const notMade = entry(A, { status: 'not_made', why: 'still used' });
  const made = entry(B, { paths: ['e2e/b.spec.ts'], change: 'y', status: 'made', commit: 'abc1234' });

  it('reopens entries closed as not made, keeps why, and leaves made ones closed', () => {
    const out = reopenE2eChanges([made, notMade], [A, B]);
    expect(out[0]).toEqual(made);
    expect(out[1]).toEqual({ ...notMade, status: 'open' });
    expect(openE2eChanges(out).map((e) => e.id)).toEqual([A]);
  });

  it('e2eRetestEvents: E2eChangesReopened and a thread line; nothing when no entry was not made', () => {
    const c = card([made, notMade, entry(uid(7), { paths: ['e2e/c.spec.ts'], change: 'z' })]);
    const events = e2eRetestEvents(c, TESTER);
    expect(types(events)).toEqual(['E2eChangesReopened', 'ThreadMessagePosted']);
    expect((events[0]!.event as { payload: unknown }).payload).toEqual({
      cardId: c.id,
      entryIds: [A],
      shiftId: TESTER,
    });
    // A comes first among the open entries once reopened
    expect(body(events[1]!)).toBe(
      'Retest: E2E change 1 was not made in an earlier test round and is open again for this tester.',
    );
    expect(e2eRetestEvents(card([made, entry(uid(7))]), TESTER)).toEqual([]);
  });

  it('resolve as not made, then reopen, then resolve as made: the helpers the projection uses agree', () => {
    let list: E2eChangeEntry[] = [entry(A)];
    list = resolveE2eChange(list, { entryId: A, made: false, why: 'blocked' });
    expect(openE2eChanges(list)).toEqual([]);
    list = reopenE2eChanges(list, [A]);
    expect(openE2eChanges(list).map((e) => [e.id, e.why])).toEqual([[A, 'blocked']]);
    const resolved = e2eResolvedEvents(
      card(list),
      {
        commands: [],
        summary: 's',
        outputExcerpt: '',
        e2eChanges: [{ entryId: A, made: true, commit: 'def5678' }],
      },
      TESTER,
    );
    expect(types(resolved)).toEqual(['E2eChangeResolved', 'ThreadMessagePosted']);
    list = resolveE2eChange(list, { entryId: A, made: true, commit: 'def5678' });
    expect(list[0]).toMatchObject({ status: 'made', commit: 'def5678' });
    expect(list[0]?.why).toBeUndefined();
  });
});
