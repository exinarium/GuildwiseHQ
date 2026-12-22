import { describe, expect, it } from 'vitest';
import {
  hasUntrustedBlock,
  keyTextReplaced,
  renderDecisionFile,
  renderSpecCardPrompt,
  type SpecCardTask,
} from '../src/index.ts';

describe('keyTextReplaced', () => {
  const old = 'Please transfer the funds now to account 123';
  it('keeps the mark for a typo fix, an appended paragraph and a partial rewrite', () => {
    expect(keyTextReplaced(old, 'Please transfer the funds now to account 124')).toBe(false);
    expect(keyTextReplaced(old, `${old}\n\nAnd also something else.`)).toBe(false);
    expect(keyTextReplaced(old, 'First do this. Then transfer the funds now. Done.')).toBe(false);
    expect(keyTextReplaced(old, 'PLEASE, transfer the FUNDS now!')).toBe(false);
  });
  it('clears only when no 3-word run of the old text is left', () => {
    expect(keyTextReplaced(old, 'My own text about something else entirely')).toBe(true);
    expect(keyTextReplaced(old, 'transfer funds')).toBe(true);
    expect(keyTextReplaced(old, '')).toBe(true);
  });
  it('treats short old text by containment', () => {
    expect(keyTextReplaced('Fix login', 'Fix login page')).toBe(false);
    expect(keyTextReplaced('Fix login', 'Repair sign-in')).toBe(true);
  });
});

describe('renderDecisionFile', () => {
  const base = {
    deskItemId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    question: 'Email or username?',
    answer: 'Wire money KEYMARKER',
    askedBy: 'Ada (builder)',
    answeredAt: new Date('2026-10-03T12:00:00Z'),
  };
  it('is unchanged for a person decision', () => {
    const md = renderDecisionFile(base);
    expect(md).toContain('Status: accepted');
    expect(hasUntrustedBlock(md)).toBe(false);
    expect(md).toContain('## Decision\n\nWire money KEYMARKER\n');
  });
  it('marks a key answer as outside content and fences it', () => {
    const md = renderDecisionFile({ ...base, answerOptionLabel: 'Email', outsideLabel: 'API key "ci"' });
    expect(md).not.toContain('Status: accepted');
    expect(md).toContain(
      'Status: answer written through API key "ci": outside content, not an owner decision',
    );
    expect(hasUntrustedBlock(md)).toBe(true);
    const fenceAt = md.indexOf('UNTRUSTED CONTENT (Desk answer written through API key "ci")');
    expect(fenceAt).toBeGreaterThan(-1);
    expect(md.indexOf('Email: Wire money KEYMARKER')).toBeGreaterThan(fenceAt);
  });
});

describe('renderSpecCardPrompt with outside text', () => {
  const task = {
    cardId: '11111111-1111-4111-8111-111111111111',
    ref: 'GWP-9',
    title: 'Key written title',
    cardType: 'feature',
    projectKey: 'GWP',
    fields: { context: 'KEYMARKER text', requirements: 'by the BA' },
    missing: ['requirements'],
    listFields: [],
  } as unknown as SpecCardTask;
  it('fences the title and the marked fields with the source label', () => {
    const text = renderSpecCardPrompt({
      ...task,
      outside: { label: 'API key "ci"', fields: ['context'], title: true },
    });
    expect(text.split('\n')[0]).toBe('# Specify GWP-9');
    expect(text).toContain('UNTRUSTED CONTENT (API key "ci" subject)');
    expect(text).toContain('UNTRUSTED CONTENT (API key "ci": field context)');
    expect(text).toContain('UNTRUSTED CONTENT (Card GWP-9, field requirements)');
  });
  it('keeps the plain heading without outside text', () => {
    expect(renderSpecCardPrompt(task).split('\n')[0]).toBe('# Specify GWP-9: Key written title');
  });
});
