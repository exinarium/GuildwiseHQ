import { DESIGN_GATE_STAGE, PUSH_BODY_MAX, PUSH_TITLE_MAX, PushPayloadSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { fitNotice } from '../src/push/notifier.ts';
import {
  type DeskPushInput,
  deskPushText,
  firstSentence,
  fitBody,
  fitTitle,
  sentenceCount,
  shorten,
  TEST_PUSH_BODY,
  WATCH_BODY_MAX,
  WATCH_TITLE_MAX,
} from '../src/push/watch-text.ts';

const LONG_TITLE =
  'Rework the whole notification pipeline so that every single message that leaves the server reads well on a phone, a tablet, a desktop browser and a very small watch screen as well';
const LONG_REASON =
  'it meets every acceptance criterion on the card, all the unit tests pass on the branch, the reviewers approved the change without remarks and nothing in the diff touches a risky path at all';

/** Each Desk item kind that notifies the owner, as the notifier builds its input. */
const ROWS: Array<{ name: string; input: DeskPushInput; advice: DeskPushInput['advice']; label: string }> = [
  {
    name: 'card approval at the design gate',
    input: {
      kind: 'approval',
      subkind: 'approval_step',
      title: 'Watch-readable notifications',
      cardTitle: 'Watch-readable notifications',
      cardRef: 'GWP-123',
      stageId: DESIGN_GATE_STAGE,
    },
    advice: { option: 'approved', reason: 'It meets all criteria.' },
    label: 'approve',
  },
  {
    name: 'card approval at another stage',
    input: {
      kind: 'approval',
      subkind: 'approval_step',
      title: 'Faster board',
      cardTitle: 'Faster board',
      cardRef: 'GWP-9',
      stageId: 'owner_approval',
    },
    advice: { option: 'approved', reason: 'The tests pass.' },
    label: 'approve',
  },
  {
    name: 'large merge',
    input: { kind: 'approval', subkind: 'large_merge', title: 'Large change', cardRef: 'GWP-5' },
    advice: { option: 'approved', reason: 'The review found nothing.' },
    label: 'approve merge',
  },
  {
    name: 'requirement gap',
    input: {
      kind: 'approval',
      subkind: 'requirement_gap',
      title: 'A requirement is missing',
      cardRef: 'GWP-12',
    },
    advice: { option: 'rejected', reason: 'The missing part is the main one.' },
    label: 'keep it open',
  },
  {
    name: 'manual test',
    input: { kind: 'approval', subkind: 'manual_qa', title: 'Try the login page', cardRef: 'GWP-40' },
    advice: { option: 'pass', reason: 'The automated run covered it.' },
    label: 'pass',
  },
  {
    name: 'question',
    input: {
      kind: 'question',
      subkind: null,
      title: 'Which database should the cache use? There are two options.',
      cardRef: 'GWP-77',
      options: [
        { id: 'o1', label: 'Postgres' },
        { id: 'o2', label: 'Redis' },
      ],
    },
    advice: { option: 'o1', reason: 'It is already in use on the server.' },
    label: 'Postgres',
  },
  {
    name: 'plain approval',
    input: { kind: 'approval', subkind: null, title: 'Keep the rule?', cardRef: null },
    advice: { option: 'approve', reason: 'Nothing changed since last time.' },
    label: 'approve',
  },
  {
    name: 'escalation',
    input: { kind: 'escalation', subkind: null, title: 'Pick a release date.', cardRef: 'GWP-3' },
    advice: { text: 'Friday', reason: 'The team is free then.' },
    label: 'Friday',
  },
  {
    name: 'rating',
    input: { kind: 'rating', subkind: null, title: 'Rate the last release.', cardRef: null },
    advice: { text: 'Good', reason: 'No bugs came back.' },
    label: 'Good',
  },
  {
    name: 'alert',
    input: {
      kind: 'alert',
      subkind: 'claude_usage_limit',
      title: 'Usage limit reached',
      body: 'The workstation hit its usage limit. Work resumes at 14:00.',
      cardRef: null,
    },
    advice: { text: 'Wait', reason: 'The limit resets soon.' },
    label: 'Wait',
  },
  {
    name: 'reminder',
    input: { kind: 'question', subkind: null, title: 'Which database?', cardRef: 'GWP-77', reminderDays: 3 },
    advice: { text: 'Postgres', reason: 'It is in use.' },
    label: 'Postgres',
  },
];

function withinLimits(w: { title: string; body: string }) {
  expect(w.title.length).toBeLessThanOrEqual(WATCH_TITLE_MAX);
  expect(w.body.length).toBeLessThanOrEqual(WATCH_BODY_MAX);
  expect(sentenceCount(w.body)).toBeGreaterThanOrEqual(1);
  expect(sentenceCount(w.body)).toBeLessThanOrEqual(2);
  expect(w.body).not.toMatch(/…\./);
  expect(w.title).not.toMatch(/\n/);
  // the words survive the final guard of every push unchanged, and the payload schema accepts them
  expect(fitNotice({ ...w, fitted: true })).toEqual(w);
  expect({ title: fitTitle(w.title), body: fitBody(w.body) }).toEqual(w);
  expect(PushPayloadSchema.safeParse({ ...w, url: '/desk', tag: 't', badge: 0 }).success).toBe(true);
}

describe('limits', () => {
  it('uses the shared payload limits of 40 and 160', () => {
    expect(WATCH_TITLE_MAX).toBe(PUSH_TITLE_MAX);
    expect(WATCH_BODY_MAX).toBe(PUSH_BODY_MAX);
    expect([PUSH_TITLE_MAX, PUSH_BODY_MAX]).toEqual([40, 160]);
    expect(
      PushPayloadSchema.safeParse({ title: 'x'.repeat(41), body: '', url: '/', tag: 't', badge: 0 }).success,
    ).toBe(false);
    expect(
      PushPayloadSchema.safeParse({ title: '', body: 'x'.repeat(161), url: '/', tag: 't', badge: 0 }).success,
    ).toBe(false);
  });
});

describe('deskPushText: every notifying kind with advice (AC1)', () => {
  for (const row of ROWS) {
    it(`${row.name}: what is needed, then the advice`, () => {
      const w = deskPushText({ ...row.input, advice: row.advice, adviserName: 'Ada' });
      withinLimits(w);
      expect(sentenceCount(w.body)).toBe(2);
      expect(w.body).toContain(`Ada advises ${row.label}`);
    });
  }

  it('reads as the card example', () => {
    expect(deskPushText({ ...(ROWS[0] as (typeof ROWS)[0]).input, advice: ROWS[0]?.advice })).toEqual({
      title: 'Approve GWP-123',
      body: 'GWP-123 design waits for your approval: Watch-readable notifications. Ada advises approve: it meets all criteria.',
    });
    const q = ROWS[5] as (typeof ROWS)[0];
    expect(deskPushText({ ...q.input, advice: q.advice })).toEqual({
      title: 'Question on GWP-77',
      body: 'Which database should the cache use? Ada advises Postgres: it is already in use on the server.',
    });
  });

  it('names the organization CEO, and Ada when there is none', () => {
    const row = ROWS[2] as (typeof ROWS)[0];
    expect(deskPushText({ ...row.input, advice: row.advice, adviserName: 'Grace' }).body).toContain(
      'Grace advises',
    );
    expect(deskPushText({ ...row.input, advice: row.advice, adviserName: null }).body).toContain(
      'Ada advises',
    );
  });

  it('has a title per kind, with the card ref when there is one', () => {
    const titles = ROWS.map((r) => deskPushText(r.input).title);
    expect(titles).toEqual([
      'Approve GWP-123',
      'Approve GWP-9',
      'Merge GWP-5?',
      'GWP-12: finish anyway?',
      'Test GWP-40',
      'Question on GWP-77',
      'An approval for you',
      'Decision on GWP-3',
      'A rating for you',
      'Usage limit reached',
      'Still open on GWP-77 · 3 days',
    ]);
  });

  it('gives an advice with only a reason, or only a label', () => {
    const base = (ROWS[7] as (typeof ROWS)[0]).input;
    expect(deskPushText({ ...base, advice: { reason: 'The team is free on Friday.' } }).body).toBe(
      'Pick a release date. Ada advises: the team is free on Friday.',
    );
    expect(deskPushText({ ...base, advice: { text: 'Friday' } }).body).toBe(
      'Pick a release date. Ada advises Friday.',
    );
  });
});

describe('deskPushText: no advice (AC2)', () => {
  for (const row of ROWS) {
    it(`${row.name}: only what is needed`, () => {
      for (const advice of [null, undefined, {}, { option: null, text: null, reason: null }]) {
        const w = deskPushText({ ...row.input, advice });
        withinLimits(w);
        expect(sentenceCount(w.body)).toBe(1);
        expect(w.body).not.toMatch(/advises|advice|recommend/i);
      }
    });
  }

  it('reads as the card example without advice', () => {
    expect(deskPushText((ROWS[3] as (typeof ROWS)[0]).input)).toEqual({
      title: 'GWP-12: finish anyway?',
      body: 'GWP-12 misses a requirement: finish anyway or keep it open?',
    });
  });

  it('never takes the asking agent pick as advice: the input has no such field', () => {
    const q = ROWS[5] as (typeof ROWS)[0];
    const row = { ...q.input, recommendation: 'o1' } as DeskPushInput;
    expect(deskPushText(row).body).toBe('Which database should the cache use?');
  });
});

describe('deskPushText: long input (AC3)', () => {
  for (const row of ROWS) {
    it(`${row.name}: a very long title, body and reason stay within the limits on a word boundary`, () => {
      const input: DeskPushInput = {
        ...row.input,
        title: LONG_TITLE,
        body: row.input.body ? LONG_TITLE : row.input.body,
        cardTitle: row.input.cardTitle ? LONG_TITLE : row.input.cardTitle,
        adviserName: 'A very long adviser name that goes on',
      };
      for (const advice of [row.advice ? { ...row.advice, reason: LONG_REASON } : null, null]) {
        const w = deskPushText({ ...input, advice });
        withinLimits(w);
        expect(sentenceCount(w.body)).toBe(advice ? 2 : 1);
        // every word of the output is a whole word of the input (or the fixed words), never half of one
        const words = `${LONG_TITLE} ${LONG_REASON} ${input.adviserName}`.split(' ');
        for (const piece of w.body.split(/\s+/)) {
          if (!piece.endsWith('…')) continue;
          const stem = piece.slice(0, -1).replace(/[^\w-]/g, '');
          if (stem) expect(words.some((x) => x.replace(/[^\w-]/g, '') === stem)).toBe(true);
        }
      }
    });
  }

  it('keeps only the first sentence of each slot', () => {
    const w = deskPushText({
      kind: 'question',
      subkind: null,
      title: 'Should we ship? It is late. Very late!',
      cardRef: null,
      advice: { text: 'Yes', reason: 'It is ready. Everything passed. Ship it.' },
    });
    expect(w.body).toBe('Should we ship? Ada advises Yes: it is ready.');
  });

  it('cleans code, markdown and secrets out of every field before measuring', () => {
    const w = deskPushText({
      kind: 'question',
      subkind: null,
      title: 'Is `rm -rf /` in **/home/user/secret** fine with token=abcd1234efgh5678?',
      cardRef: null,
      advice: {
        text: 'No',
        reason: 'The key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 leaked ```x```.',
      },
    });
    withinLimits(w);
    expect(w.body).not.toMatch(/rm -rf|abcd1234|abcdefghijklmnop|\*\*\/|```/);
    expect(w.body).toContain('***');
  });

  it('drops a reason that would not fit in a useful length, and keeps the label', () => {
    const w = deskPushText({
      kind: 'question',
      subkind: null,
      title: LONG_TITLE,
      cardRef: null,
      advice: { text: 'Take the second option', reason: LONG_REASON },
    });
    withinLimits(w);
    expect(w.body).toMatch(/Ada advises Take the second option(: .{12,})?[.…]$/);
  });
});

describe('the text helpers', () => {
  it('shortens on a word boundary and ends with …', () => {
    expect(shorten('one two three four', 12)).toBe('one two…');
    expect(shorten('one two three', 13)).toBe('one two three');
    expect(shorten('one two, three', 10)).toBe('one two…');
    expect(shorten('x'.repeat(60), 40)).toBe(`${'x'.repeat(39)}…`);
    expect(shorten('one twothree', 8)).toBe('one…');
  });

  it('never cuts inside a word over many lengths', () => {
    const text = LONG_REASON;
    const words = new Set(text.split(' '));
    for (let max = 5; max <= text.length + 2; max++) {
      const s = shorten(text, max);
      expect(s.length).toBeLessThanOrEqual(max);
      if (s === text) continue;
      expect(s.endsWith('…')).toBe(true);
      const last = s.slice(0, -1).split(' ').pop() ?? '';
      expect(words.has(last) || words.has(`${last},`)).toBe(true);
    }
  });

  it('fits a title on one line of at most 40 characters', () => {
    expect(fitTitle('Still waiting for you:\nthe whole notification pipeline rework')).toBe(
      'Still waiting for you: the whole…',
    );
    expect(fitTitle('Budget used up')).toBe('Budget used up');
  });

  it('fits a body to two sentences and 160 characters', () => {
    expect(fitBody('One. Two. Three.')).toBe('One. Two.');
    expect(fitBody('A plain line without a stop')).toBe('A plain line without a stop');
    const long = fitBody(`${LONG_TITLE}. ${LONG_REASON}.`);
    expect(long.length).toBeLessThanOrEqual(160);
    expect(sentenceCount(long)).toBeLessThanOrEqual(2);
  });

  it('counts sentences and finds the first one', () => {
    expect(sentenceCount('One. Two? Three!')).toBe(3);
    expect(sentenceCount('Version 1.2 is out')).toBe(1);
    expect(sentenceCount('Wait… then go.')).toBe(2);
    expect(sentenceCount('')).toBe(0);
    expect(firstSentence('Use v1.2 now. Then stop.')).toBe('Use v1.2 now.');
    expect(firstSentence('No stop here')).toBe('No stop here');
  });

  it('has a test notification that uses nearly the whole body in two sentences', () => {
    expect(TEST_PUSH_BODY.length).toBeGreaterThanOrEqual(150);
    expect(TEST_PUSH_BODY.length).toBeLessThanOrEqual(160);
    expect(sentenceCount(TEST_PUSH_BODY)).toBe(2);
    expect(fitBody(TEST_PUSH_BODY)).toBe(TEST_PUSH_BODY);
  });
});
