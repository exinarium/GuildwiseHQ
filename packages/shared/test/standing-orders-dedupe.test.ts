import { describe, expect, it } from 'vitest';
import {
  dedupeStandingOrders,
  renderShiftPrompt,
  renderStandingOrderBlock,
  type ShiftBrief,
  splitVaultOrderBlocks,
  threadWithoutShownHandoffs,
} from '../src/index.ts';

const A = {
  title: 'Broke convention',
  body: 'Before handing off, compare your diff with the surrounding code.',
};
const B = {
  title: 'No or weak tests',
  body: 'Write or update tests together with every code change.\n\nRun them.',
};

const vaultFile = (
  ...orders: Array<{ title: string; body: string; reviewDate?: string }>
): { title: string; body: string } => ({
  title: 'Vault standing orders',
  body: orders
    .map((o) => renderStandingOrderBlock({ ...o, addedDay: '2026-12-22' }))
    .join('')
    .trim(),
});

describe('splitVaultOrderBlocks', () => {
  it('splits at ## headings, takes the date lines off the body and keeps the header text', () => {
    const { head, blocks } = splitVaultOrderBlocks(
      `# Orders\n\nIntro.\n${renderStandingOrderBlock({ ...A, addedDay: '2026-12-22', reviewDate: '2027-03-01' })}`,
    );
    expect(head.trim()).toBe('# Orders\n\nIntro.');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      title: A.title,
      body: A.body,
      added: '2026-12-22',
      reviewBy: '2027-03-01',
    });
  });

  it('does not split at a ## line inside a code fence', () => {
    const { blocks } = splitVaultOrderBlocks('## One\n\n```\n## not a heading\n```\n\n## Two\n\nText');
    expect(blocks.map((b) => b.title)).toEqual(['One', 'Two']);
    expect(blocks[0]!.body).toContain('## not a heading');
  });
});

describe('dedupeStandingOrders: each standing order once, the ledger copy wins', () => {
  it('drops the dated vault copy of every ledger order and keeps the ledger text in full', () => {
    const out = dedupeStandingOrders([vaultFile(A, B)], [A, B]);
    expect(out.vault).toEqual([]);
    expect(out.ledger).toEqual([A, B]);
  });

  it('matches bodies that differ only in white space', () => {
    const out = dedupeStandingOrders([vaultFile({ ...A, body: `  ${A.body.replace(/ /g, '\n')}  ` })], [A]);
    expect(out.vault).toEqual([]);
  });

  it('carries a review date of the vault copy over to the ledger order', () => {
    const out = dedupeStandingOrders([vaultFile({ ...A, reviewDate: '2027-03-01' })], [A]);
    expect(out.vault).toEqual([]);
    expect(out.ledger[0]!.body).toBe(`${A.body}\n\n_Review by 2027-03-01._`);
  });

  it('keeps vault text that matches no ledger order, in its original form, with the file header', () => {
    const own = { title: 'Vault only', body: 'Written by hand in the vault.' };
    const file = { title: 'Vault standing orders', body: `Header.\n${vaultFile(A, own).body}` };
    const out = dedupeStandingOrders([file], [A]);
    expect(out.ledger).toEqual([A]);
    expect(out.vault).toHaveLength(1);
    expect(out.vault[0]!.title).toBe('Vault standing orders');
    expect(out.vault[0]!.body).toContain('Header.');
    expect(out.vault[0]!.body).toContain(
      '## Vault only\n\nWritten by hand in the vault.\n\n_Added 2026-12-22._',
    );
    expect(out.vault[0]!.body).not.toContain(A.body);
  });

  it('keeps a vault file with no ## blocks as it is', () => {
    const file = { title: 'Vault standing orders', body: 'Rules of the vault' };
    expect(dedupeStandingOrders([file], [A]).vault).toEqual([file]);
  });

  it('one vault block removes one ledger match only', () => {
    const twin = { title: 'Twin', body: A.body };
    const out = dedupeStandingOrders([vaultFile(A, A)], [A, twin]);
    expect(out.vault).toEqual([]);
    expect(out.ledger).toHaveLength(2);
  });

  it('drops a second vault order with the same text (two vaults holding the same file)', () => {
    const own = { title: 'x', body: '## Own\n\nOnly here.' };
    const out = dedupeStandingOrders([own, { ...own, title: 'y' }], []);
    expect(out.vault).toEqual([own]);
  });
});

const U = '0192f3a0-0000-7000-8000-000000000001';
const NOTE = 'Planned the work.\nThe design is in docs/x.md.';
const brief = (over: Partial<ShiftBrief> = {}): ShiftBrief =>
  ({
    shift: {
      id: U,
      kind: 'work',
      stage: 'build',
      stageLabel: 'Build',
      doneCriteria: 'Done.',
      outcomes: [],
      maxShiftMinutes: 30,
    },
    agent: { id: U, name: 'Bea', seniority: 'junior' },
    card: {
      id: U,
      ref: 'WEB-1',
      title: 'A card',
      cardType: 'feature',
      fields: {},
      riskTier: null,
      reworkRound: 0,
      completionAction: null,
      docsNeeded: false,
      dependencies: [],
    },
    project: { id: U, key: 'WEB', name: 'Web', workingBranch: 'main', e2eGlobs: [], architecturalGlobs: [] },
    role: { key: 'builder', name: 'Builder', instructions: '', coreRules: [], skills: [] },
    handoffs: [
      {
        stage: 'planning',
        agentName: 'Brian',
        outcome: 'planned',
        note: NOTE,
        at: '2027-01-01T10:00:00.000Z',
      },
    ],
    reviewComments: [],
    thread: [
      { authorName: 'Brian', kind: 'handoff', body: `${NOTE}\n`, at: '2027-01-01T10:00:00.000Z' },
      { authorName: 'Owner', kind: 'comment', body: 'Go on.', at: '2027-01-01T10:05:00.000Z' },
    ],
    standingOrders: [],
    ledger: [],
    ...over,
  }) as unknown as ShiftBrief;

const count = (text: string, part: string): number => text.split(part).length - 1;

describe('handoffs once: the thread copy of a handoff shown in full is a pointer', () => {
  it('prints the handoff note once, in full, and keeps the thread order with a pointer line', () => {
    const prompt = renderShiftPrompt(brief());
    expect(count(prompt, 'Planned the work.')).toBe(1);
    expect(prompt).toContain(NOTE);
    expect(prompt).toContain(
      '- Brian (handoff, 2027-01-01T10:00:00.000Z): shown in full under Previous handoffs.',
    );
    expect(prompt.indexOf('shown in full under Previous handoffs')).toBeLessThan(prompt.indexOf('Go on.'));
  });

  it('replaces a cut thread copy that starts the note', () => {
    const cut = { authorName: 'Brian', kind: 'handoff', body: 'Planned the ...', at: 'x', cut: true };
    expect(threadWithoutShownHandoffs([cut], [NOTE])[0]).toMatchObject({ shownAbove: true });
  });

  it("keeps a thread message that does not match, an outside message and a person's comment in full", () => {
    const other = { authorName: 'Brian', kind: 'handoff', body: 'Something else.', at: 'x' };
    const otherReview = { authorName: 'Alan', kind: 'review', body: 'Something else.', at: 'x' };
    const outside = { authorName: 'Eve', kind: 'handoff', body: NOTE, at: 'x', untrusted: true };
    const comment = { authorName: 'Brian', kind: 'comment', body: NOTE, at: 'x' };
    const out = threadWithoutShownHandoffs([other, otherReview, outside, comment], [NOTE]);
    expect(out.some((m) => 'shownAbove' in m)).toBe(false);
  });

  it('replaces the thread copy of a review or test handoff shown in full', () => {
    const review = { authorName: 'Alan', kind: 'review', body: NOTE, at: 'x' };
    const test = { authorName: 'Tess', kind: 'test', body: NOTE, at: 'y' };
    const out = threadWithoutShownHandoffs([review, test], [NOTE]);
    expect(out.every((m) => m.shownAbove === true)).toBe(true);
  });

  it('tells a review handoff once in the prompt, with a pointer naming its kind', () => {
    const b = brief();
    const reviewBrief = {
      ...b,
      handoffs: [{ ...b.handoffs[0], stage: 'pre_review', agentName: 'Alan', outcome: 'approve' }],
      thread: [{ authorName: 'Alan', kind: 'review', body: NOTE, at: '2027-01-01T10:00:00.000Z' }],
    } as never;
    const prompt = renderShiftPrompt(reviewBrief);
    expect(count(prompt, 'Planned the work.')).toBe(1);
    expect(prompt).toContain(NOTE);
    expect(prompt).toContain(
      '- Alan (review, 2027-01-01T10:00:00.000Z): shown in full under Previous handoffs.',
    );
  });

  it('keeps the thread copy when the handoff is only a one-liner under Previous handoffs', () => {
    const many = Array.from({ length: 6 }, (_, i) => ({
      stage: 'build',
      agentName: 'Brian',
      outcome: 'handoff',
      note: i === 0 ? NOTE : `Note ${i}`,
      at: `2027-01-01T10:0${i}:00.000Z`,
    }));
    const prompt = renderShiftPrompt(brief({ handoffs: many } as never));
    expect(prompt).not.toContain('shown in full under Previous handoffs');
    expect(prompt).toContain(NOTE);
  });
});
