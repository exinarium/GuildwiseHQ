import { describe, expect, it } from 'vitest';
import {
  CHECK_RUNS_UNAVAILABLE,
  type ChecklistItem,
  type CheckRunRecord,
  checkRunRefusal,
  FinishWithGapParamsSchema,
  GAP_SECTION_EMPTY,
  gapFinishRefusal,
  gapNeedsCheckRun,
  isNeverRan,
  isSecurityItem,
  renderGapSection,
} from '../src/index.ts';

const item = (over: Partial<ChecklistItem> = {}): ChecklistItem => ({
  kind: 'acceptance',
  text: 'The photo upload works on an iPhone',
  class: 'required',
  verdict: 'not_met',
  reason: 'The upload failed on the simulator build',
  ...over,
});

describe('isSecurityItem', () => {
  it('is security by flag or by wording, and nothing can unmark it', () => {
    expect(isSecurityItem(item())).toBe(false);
    expect(isSecurityItem(item({ security: true }))).toBe(true);
    expect(isSecurityItem(item({ text: 'Only the owner can change permissions' }))).toBe(true);
    expect(isSecurityItem(item({ text: '[security] rotate the key' }))).toBe(true);
    expect(isSecurityItem(item({ text: 'Tokens are redacted in logs', security: false }))).toBe(true);
  });
});

describe('isNeverRan', () => {
  it('is never-ran by flag, by a deferred verdict or by the wording of the reason', () => {
    expect(isNeverRan(item())).toBe(false);
    expect(isNeverRan(item({ neverRan: true }))).toBe(true);
    expect(isNeverRan(item({ verdict: 'deferred' }))).toBe(true);
    expect(isNeverRan(item({ reason: 'E2E not run in the sandbox' }))).toBe(true);
    expect(isNeverRan(item({ reason: 'Untested on hardware' }))).toBe(true);
    expect(isNeverRan(item({ reason: 'The suite was skipped' }))).toBe(true);
  });
});

describe('gapFinishRefusal (AC1, AC2)', () => {
  const ok = { item: 1, reasonClass: 'real_device', reason: 'Only a real iPhone has the camera roll API' };

  it('accepts real_device and runs_elsewhere with a reason of her own for a failed, non-security item', () => {
    expect(gapFinishRefusal([item()], [ok])).toBeNull();
    expect(
      gapFinishRefusal(
        [item()],
        [{ item: 1, reasonClass: 'runs_elsewhere', reason: 'The nightly device farm runs this check' }],
      ),
    ).toBeNull();
  });

  it('refuses any other reason class', () => {
    expect(gapFinishRefusal([item()], [{ ...ok, reasonClass: 'too_hard' }])).toMatch(
      /real device or the check runs elsewhere/,
    );
  });

  it('refuses an empty, short or copied reason', () => {
    expect(gapFinishRefusal([item()], [{ ...ok, reason: '' }])).toMatch(/own words/);
    expect(gapFinishRefusal([item()], [{ ...ok, reason: 'device' }])).toMatch(/own words/);
    expect(
      gapFinishRefusal([item()], [{ ...ok, reason: ' the upload FAILED on the simulator build ' }]),
    ).toMatch(/repeats the finalize reason/);
  });

  it('refuses when a missing item has no gap, is named twice or is out of range', () => {
    const two = [item(), item({ text: 'Works offline' })];
    expect(gapFinishRefusal(two, [ok])).toMatch(/without one: item 2 \(Works offline\)/);
    expect(gapFinishRefusal(two, [ok, ok])).toMatch(/more than once: 1/);
    expect(gapFinishRefusal([item()], [ok, { ...ok, item: 3 }])).toMatch(/out of range/);
    expect(gapFinishRefusal([], [])).toMatch(/no missing item/);
  });

  it('refuses a security item or a never-ran check without a check run', () => {
    expect(gapFinishRefusal([item({ security: true })], [ok])).toMatch(/security criterion.*Card 69/);
    expect(gapFinishRefusal([item({ text: 'Secrets never leak to the log' })], [ok])).toMatch(
      /security criterion/,
    );
    expect(gapFinishRefusal([item({ verdict: 'deferred' })], [ok])).toMatch(/never ran.*Card 69/);
    expect(gapFinishRefusal([item({ reason: 'not tested on a device' })], [ok])).toMatch(/never ran/);
    expect(gapFinishRefusal([item({ neverRan: true })], [ok])).toMatch(/never ran/);
    expect(gapFinishRefusal([item()], [{ ...ok, neverRan: true }])).toMatch(/never ran/);
    expect(gapFinishRefusal([item({ security: true })], [{ ...ok, checkRun: 'run-1' }])).toBeNull();
  });

  it('gapNeedsCheckRun follows the same rules (the server then looks the run up)', () => {
    expect(gapNeedsCheckRun(item(), {})).toBe(false);
    expect(gapNeedsCheckRun(item({ security: true }), {})).toBe(true);
    expect(gapNeedsCheckRun(item(), { neverRan: true })).toBe(true);
    expect(CHECK_RUNS_UNAVAILABLE).toMatch(/not available on this server yet/);
  });
});

describe('checkRunRefusal (AC2)', () => {
  const raisedAt = new Date('2026-12-24T10:00:00Z');
  const run = (over: Partial<CheckRunRecord> = {}): CheckRunRecord => ({
    id: 'run-1',
    cardId: 'card-1',
    status: 'failed',
    headSha: 'abc',
    finishedAt: new Date('2026-12-24T11:00:00Z'),
    ...over,
  });
  const at = { runId: 'run-1', cardId: 'card-1', raisedAt, headSha: 'abc' };

  it('accepts a finished run of this card at its head, after the gap was raised', () => {
    expect(checkRunRefusal(run(), at)).toBeNull();
    expect(checkRunRefusal(run({ status: 'passed', headSha: null }), at)).toBeNull();
  });

  it('refuses a missing run, another card, an unfinished or errored run, an older run or another commit', () => {
    expect(checkRunRefusal(null, at)).toMatch(/not found/);
    expect(checkRunRefusal(run({ cardId: 'card-2' }), at)).toMatch(/another card/);
    expect(checkRunRefusal(run({ status: 'running' }), at)).toMatch(/did not finish/);
    expect(checkRunRefusal(run({ status: 'error' }), at)).toMatch(/did not finish/);
    expect(checkRunRefusal(run({ finishedAt: new Date('2026-12-24T09:00:00Z') }), at)).toMatch(
      /before this gap/,
    );
    expect(checkRunRefusal(run({ headSha: 'def' }), at)).toMatch(/another commit/);
  });
});

describe('FinishWithGapParamsSchema', () => {
  it('parses --gaps given as a JSON string', () => {
    const p = FinishWithGapParamsSchema.parse({
      item: '6d3c7f3a-5a0e-4a8e-9b7c-0a1b2c3d4e5f',
      decision: 'finish',
      gaps: '[{"item":1,"reasonClass":"real_device","reason":"Needs the phone camera"}]',
      note: 'Device only',
    });
    expect(p.gaps).toEqual([{ item: 1, reasonClass: 'real_device', reason: 'Needs the phone camera' }]);
  });
});

describe('renderGapSection (AC4)', () => {
  it('lists every gap with its reason, and says so when there is none', () => {
    const text = renderGapSection([
      {
        cardRef: 'GWP-12',
        cardTitle: 'Upload',
        itemKind: 'acceptance',
        itemText: 'Works on an iPhone',
        reasonClass: 'real_device',
        reason: 'Only a real phone has the camera.',
        checkRun: { id: 'run-1', status: 'failed' },
        decidedBy: 'ceo',
      },
      {
        cardRef: 'GWP-13',
        cardTitle: 'Sync',
        itemKind: 'requirement',
        itemText: 'Nightly sync',
        reasonClass: null,
        reason: 'Runs in the nightly job',
        checkRun: null,
        decidedBy: 'owner',
      },
    ]);
    expect(text).toBe(
      [
        '## Finished with a gap',
        '- GWP-12 (Upload): acceptance criterion "Works on an iPhone": needs a real device. Only a real phone has the camera. Check run run-1 (failed). Decided by Ada.',
        '- GWP-13 (Sync): requirement "Nightly sync": Runs in the nightly job. Decided by you.',
      ].join('\n'),
    );
    expect(renderGapSection([])).toBe(`## Finished with a gap\n${GAP_SECTION_EMPTY}`);
  });
});
