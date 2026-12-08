import { describe, expect, it } from 'vitest';
import {
  BUILTIN_ROLES,
  type ChecklistItem,
  effectiveClass,
  missingRequired,
  normaliseItemText,
  REQUIREMENT_GAP_TITLE_MAX,
  RequirementChecklistSchema,
  requirementGapTitle,
} from '../src/index.ts';

const item = (over: Partial<ChecklistItem> = {}): ChecklistItem => ({
  kind: 'requirement',
  text: 'Pin the digests',
  class: 'required',
  verdict: 'not_met',
  reason: 'no approved values',
  ...over,
});

describe('requirement checklist', () => {
  it('accepts only optional wording as optional', () => {
    expect(effectiveClass(item({ class: 'optional', text: 'Add a flag if possible' }))).toBe('optional');
    expect(effectiveClass(item({ class: 'optional', text: 'Nice to have: a log line' }))).toBe('optional');
    expect(effectiveClass(item({ class: 'optional', text: 'Where feasible, cache it' }))).toBe('optional');
    // labelled optional by the agent but the card does not say so
    expect(effectiveClass(item({ class: 'optional', text: 'Pin the digests' }))).toBe('required');
    // worded optional, but the agent called it required: required
    expect(effectiveClass(item({ class: 'required', text: 'Add a flag if possible' }))).toBe('required');
  });

  it('lists required items that are not met or deferred without agreement', () => {
    const items = [
      item({ text: 'a', verdict: 'met' }),
      item({ text: 'b', verdict: 'not_met' }),
      item({ text: 'c', verdict: 'deferred' }),
      item({ text: 'd if possible', class: 'optional', verdict: 'not_met' }),
    ];
    expect(missingRequired(items).map((i) => i.text)).toEqual(['b', 'c']);
    expect(missingRequired([items[0]!, items[3]!])).toEqual([]);
  });

  it('a deferred item with a verified agreement, or an earlier Finish anyway, does not block', () => {
    const d = item({ text: 'Pin  the DIGESTS', verdict: 'deferred', agreement: 'abc' });
    expect(missingRequired([d], new Set(), new Set(['abc']))).toEqual([]);
    expect(missingRequired([d], new Set(), new Set(['other']))).toHaveLength(1);
    expect(missingRequired([{ ...d, agreement: undefined }], new Set(), new Set(['abc']))).toHaveLength(1);
    expect(missingRequired([d], new Set([normaliseItemText('pin the digests')]))).toEqual([]);
    // an agreement never excuses a not-met item
    expect(missingRequired([{ ...d, verdict: 'not_met' }], new Set(), new Set(['abc']))).toHaveLength(1);
  });

  it('words the Desk title and keeps it short', () => {
    expect(requirementGapTitle('GWP-1', [item()])).toBe(
      'GWP-1 would finish without: Pin the digests. Finish anyway, or keep it open?',
    );
    const many = Array.from({ length: 20 }, (_, i) =>
      item({ text: `Requirement number ${i} ${'x'.repeat(100)}` }),
    );
    const title = requirementGapTitle('GWP-1', many);
    expect(title.length).toBeLessThanOrEqual(REQUIREMENT_GAP_TITLE_MAX);
    expect(title).toMatch(/\(and \d+ more\)\. Finish anyway, or keep it open\?$/);
  });

  it('never words a title longer than a Desk item update allows', () => {
    // Two items of 120 (cut) and 100 characters on GWP-114: 285 characters before the cap.
    const two = [item({ text: 'a'.repeat(150) }), item({ text: 'b'.repeat(100) })];
    const title = requirementGapTitle('GWP-114', two);
    expect(REQUIREMENT_GAP_TITLE_MAX).toBe(280);
    expect(title.length).toBeLessThanOrEqual(280);
    expect(title).toBe(
      `GWP-114 would finish without: ${'a'.repeat(117)}... (and 1 more). Finish anyway, or keep it open?`,
    );
    for (const n of [1, 2, 3, 5, 40]) {
      for (const len of [10, 99, 118, 119, 120, 121, 200]) {
        const list = Array.from({ length: n }, (_, i) => item({ text: `${i} ${'y'.repeat(len)}` }));
        expect(requirementGapTitle('GWP-114', list).length).toBeLessThanOrEqual(280);
      }
    }
    // even an absurdly long card ref keeps the title in bounds
    const long = requirementGapTitle('R'.repeat(260), two);
    expect(long.length).toBeLessThanOrEqual(280);
  });

  it('validates the checklist shape', () => {
    expect(RequirementChecklistSchema.safeParse({ items: [item()] }).success).toBe(true);
    expect(RequirementChecklistSchema.safeParse({ items: [] }).success).toBe(false);
    expect(RequirementChecklistSchema.safeParse({ items: [{ ...item(), verdict: 'maybe' }] }).success).toBe(
      false,
    );
    expect(RequirementChecklistSchema.safeParse({ items: [{ ...item(), reason: '' }] }).success).toBe(false);
  });
});

describe('the checklist instruction in the briefs', () => {
  const text = (key: string) => BUILTIN_ROLES.find((r) => r.key === key)?.instructions ?? '';
  it.each(['reviewer', 'ba'])('%s: every requirement and criterion, class, verdict and reason', (key) => {
    const t = text(key);
    expect(t).toContain('--checklist-file');
    for (const w of ['met', 'not_met', 'deferred', 'required', 'optional', 'reason']) expect(t).toContain(w);
    expect(t).toMatch(/every requirement and (every )?acceptance criterion/);
  });
  it('the BA is told the server asks the owner, and the builder never invents owner values', () => {
    expect(text('ba')).toMatch(/Finish anyway \/ Keep it open/);
    expect(text('builder')).toMatch(/Never invent a value the owner has to approve/);
  });
});
