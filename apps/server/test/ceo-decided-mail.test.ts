import type { DecidedEntry } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ceoReportMail, decidedForMail } from '../src/mail/ceo.ts';

const entry: DecidedEntry = {
  decisionId: '11111111-1111-4111-8111-111111111111',
  at: '2026-12-20T10:00:00.000Z',
  what: 'Cancelled TOY-4',
  why: 'It was a duplicate',
  basis: 'go_with_recommendations',
  level: 'hands_off',
  reversible: true,
  actionId: null,
  undoable: false,
  undone: false,
  corrected: false,
  subject: { kind: 'card', id: 'c1', label: 'TOY-4', cardRef: 'TOY-4' },
  change: null,
  instead: [],
};
const mail = (decided: DecidedEntry[]) =>
  ceoReportMail({
    to: 'o@example.com',
    name: 'Olu',
    ceoName: 'Cora',
    origin: 'https://app.example.com',
    localDate: '2026-12-21',
    report: 'All quiet.',
    fallback: false,
    decided: decidedForMail({ decided, handled: { entries: [], more: 0, moreWhat: '' } }, 'item-1'),
  });

describe('the daily report mail: Decided for you', () => {
  it('lists the decision with Correct this and Show the change', () => {
    const m = mail([entry]);
    const text = String(m.text);
    expect(text).toContain('Decided for you');
    expect(text).toContain('Cancelled TOY-4');
    expect(text).toContain('It was a duplicate');
    expect(text).toContain('Correct this');
    expect(text).toContain('https://app.example.com/cards/TOY-4');
  });
  it('says nothing was decided when there were none', () => {
    expect(String(mail([]).text)).toContain('Cora decided nothing for you yesterday.');
  });
});
