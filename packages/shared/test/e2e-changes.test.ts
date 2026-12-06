import { describe, expect, it } from 'vitest';
import {
  briefE2eChanges,
  E2E_CHANGE_PATHS_MAX,
  E2E_CHANGES_PER_CARD_MAX,
  E2eChangeEntrySchema,
  E2eChangeInputSchema,
  GuardViolation,
  openE2eChanges,
  parseE2eChangeNotMade,
  RoutedE2eChangesSchema,
  renderShiftPrompt,
  ShiftReportMsgSchema,
  TestEvidence,
} from '../src/index.ts';
import { buildBrief } from './fixtures.ts';

const SPEC = 'e2e/combined/specs/d-quiet.spec.ts';
const entry = (over: Record<string, unknown> = {}) =>
  E2eChangeEntrySchema.parse({
    id: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    paths: [SPEC],
    change: 'Delete `allowDocker: true` and reword the comment above it',
    source: 'reviewer',
    at: '2026-12-05T00:00:00.000Z',
    ...over,
  });

describe('E2E change schemas', () => {
  it('an entry defaults to open; input needs 1 to 10 paths and a change', () => {
    expect(entry().status).toBe('open');
    expect(E2eChangeInputSchema.safeParse({ paths: [], change: 'x' }).success).toBe(false);
    expect(E2eChangeInputSchema.safeParse({ paths: [SPEC], change: ' ' }).success).toBe(false);
    expect(E2eChangeInputSchema.safeParse({ paths: Array(11).fill(SPEC), change: 'x' }).success).toBe(false);
  });

  it('GuardViolation carries optional paths; TestEvidence carries claims and results; the report envelope entries', () => {
    expect(GuardViolation.parse({ rule: 'r', detail: 'd' })).toEqual({ rule: 'r', detail: 'd' });
    expect(GuardViolation.parse({ rule: 'r', detail: 'd', paths: [SPEC] }).paths).toEqual([SPEC]);
    const ev = TestEvidence.parse({
      summary: 's',
      e2eChangeClaims: [{ n: 1, made: true }],
      e2eChanges: [{ entryId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1', made: true, commit: 'abc1234' }],
    });
    expect(ev.e2eChanges?.[0]?.commit).toBe('abc1234');
    const msg = ShiftReportMsgSchema.parse({
      v: 1,
      id: 'm1',
      ts: '2026-12-05T00:00:00.000Z',
      type: 'shift.report',
      shiftId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      reportId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a2',
      report: { kind: 'comment', note: 'n' },
      e2eChanges: [{ paths: [SPEC], change: 'c', note: 'from a refused builder handoff' }],
    });
    expect(msg.e2eChanges?.[0]?.note).toBe('from a refused builder handoff');
  });

  it('parses --e2e-change-not-made values', () => {
    expect(parseE2eChangeNotMade('2: the spec is gone')).toEqual({ n: 2, why: 'the spec is gone' });
    expect(parseE2eChangeNotMade('2')).toBeNull();
    expect(parseE2eChangeNotMade('two: x')).toBeNull();
    expect(parseE2eChangeNotMade('0: x')).toBeNull();
  });

  it('open entries keep their order', () => {
    const a = entry({ id: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1', status: 'made' });
    const b = entry({ id: '019e3f6a-7b1c-7a2d-8c3e-0123456789a2' });
    expect(openE2eChanges([a, b])).toEqual([b]);
    expect(openE2eChanges(undefined)).toEqual([]);
  });
});

describe('E2E changes in the shift prompt', () => {
  const withRole = (key: string) => {
    const b = buildBrief();
    return {
      ...b,
      role: { ...b.role, key },
      e2eChanges: [
        entry(),
        entry({ id: '019e3f6a-7b1c-7a2d-8c3e-0123456789a3', status: 'made', commit: 'abcdef1234' }),
      ],
    };
  };

  it('the tester gets numbered tasks with the report flags, entry texts as org text', () => {
    const p = renderShiftPrompt(withRole('tester'));
    expect(p).toContain('E2E changes required (tasks)');
    expect(p).toContain(`1. ${SPEC}`);
    expect(p).toContain('--e2e-change-made <n>');
    expect(p).toContain('--e2e-change-not-made "<n>: <why>"');
    expect(p).toContain('Done (made in abcdef1)');
    expect(p).toMatch(/ORG TEXT \(E2E change\)[\s\S]*allowDocker/);
  });

  it('the builder is told not to edit the specs', () => {
    const p = renderShiftPrompt(withRole('builder'));
    expect(p).toContain('E2E changes the tester makes');
    expect(p).toContain('Do not edit these specs');
  });

  it('a reviewer is told how to record a missing one', () => {
    expect(renderShiftPrompt(withRole('reviewer'))).toContain('aom e2e-change --path <spec>');
  });

  it('no entries: no section', () => {
    expect(renderShiftPrompt(buildBrief())).not.toContain('E2E change');
  });
});

describe('the per-card cap', () => {
  const ids = (n: number) => `019e3f6a-7b1c-7a2d-8c3e-${String(n).padStart(12, '0')}`;
  const many = (n: number, status: (i: number) => 'open' | 'made' | 'not_made') =>
    Array.from({ length: n }, (_, i) => entry({ id: ids(i), status: status(i) }));

  it('briefE2eChanges returns a list at or under the cap as it is', () => {
    const list = many(E2E_CHANGES_PER_CARD_MAX, (i) => (i % 2 ? 'made' : 'open'));
    expect(briefE2eChanges(list)).toEqual(list);
    expect(briefE2eChanges([])).toEqual([]);
  });

  it('briefE2eChanges past the cap keeps every open entry and the newest closed ones, in recorded order', () => {
    const openAt = new Set([0, 3, 7, 12, 18, 24]);
    const list = many(E2E_CHANGES_PER_CARD_MAX + 5, (i) => (openAt.has(i) ? 'open' : 'made'));
    const out = briefE2eChanges(list);
    expect(out).toHaveLength(E2E_CHANGES_PER_CARD_MAX);
    expect(out.filter((e) => e.status === 'open').map((e) => e.id)).toEqual([...openAt].map(ids));
    const closed = list.filter((e) => e.status !== 'open');
    const kept = closed.slice(-(E2E_CHANGES_PER_CARD_MAX - openAt.size)).map((e) => e.id);
    expect(out.filter((e) => e.status !== 'open').map((e) => e.id)).toEqual(kept);
    const order = out.map((e) => list.indexOf(e));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('briefE2eChanges with more open entries than the cap keeps the first ones', () => {
    const list = many(E2E_CHANGES_PER_CARD_MAX + 2, () => 'open');
    expect(briefE2eChanges(list)).toEqual(list.slice(0, E2E_CHANGES_PER_CARD_MAX));
  });

  it('RoutedE2eChangesSchema caps the entries and the paths of one entry', () => {
    const routed = (paths: string[]) => ({ paths, change: 'x', note: 'n' });
    expect(
      RoutedE2eChangesSchema.safeParse(Array(E2E_CHANGES_PER_CARD_MAX).fill(routed([SPEC]))).success,
    ).toBe(true);
    expect(
      RoutedE2eChangesSchema.safeParse(Array(E2E_CHANGES_PER_CARD_MAX + 1).fill(routed([SPEC]))).success,
    ).toBe(false);
    expect(
      RoutedE2eChangesSchema.safeParse([routed(Array(E2E_CHANGE_PATHS_MAX + 1).fill(SPEC))]).success,
    ).toBe(false);
  });
});
