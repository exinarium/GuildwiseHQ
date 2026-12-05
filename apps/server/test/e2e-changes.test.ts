import type { E2eChangeEntry } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  appendE2eChange,
  e2eChangesOf,
  e2eResolvedEvents,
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
