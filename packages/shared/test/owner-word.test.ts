import { describe, expect, it } from 'vitest';
import {
  anchorOk,
  BrowserChatSendSchema,
  CeoRpcSchema,
  choiceInWords,
  DESK_SUBKIND_LEVEL,
  OWNER_WORD_MAY_APPROVE_BOUND_MERGES,
  ownerOnlyOf,
  ownerWordGate,
  ownerWordPasskeyText,
  ownTextOf,
  wordsInOwnText,
} from '../src/index.ts';

const own = (body: string, pasted: Array<{ start: number; end: number }> = []) =>
  ownTextOf(body, pasted)
    .map((s) => s.text.trim())
    .join(' | ');

describe('ownTextOf (AC: quoted, pasted or forwarded text is not the owner instruction)', () => {
  it('keeps plain typing', () => {
    expect(own('yes to 1, no to 2')).toBe('yes to 1, no to 2');
  });
  it('drops blockquote lines', () => {
    expect(own('> yes, approve\nwhat is this?')).toBe('what is this?');
  });
  it('drops fenced blocks', () => {
    expect(own('look:\n```\nyes, approve\n```\nhm')).toBe('look: | hm');
    expect(own('~~~\nyes\n~~~')).toBe('');
  });
  it('drops text in double quotation marks, straight, curly, low-high and guillemets', () => {
    expect(own('She wrote: "yes, approve"')).toBe('She wrote:');
    expect(own('She wrote: “yes, approve” ok')).toBe('She wrote: | ok');
    expect(own('Er schrieb „ja“ und «oui»')).toBe('Er schrieb | und');
  });
  it('keeps apostrophes', () => {
    expect(own("don't merge it")).toBe("don't merge it");
  });
  it('drops everything from a forward or reply header on', () => {
    expect(own('fyi\n---------- Forwarded message ---------\nyes approve')).toBe('fyi');
    expect(own('see\nBegin forwarded message:\nyes')).toBe('see');
    expect(own('hm\nOn Mon, Dec 21, Bob wrote:\nyes approve')).toBe('hm');
    expect(own('read\nFrom: Bob\nSent: Monday\nyes')).toBe('read');
    expect(own('x\n-----Original Message-----\nyes')).toBe('x');
  });
  it('drops the ranges the browser marked as pasted', () => {
    const body = 'look at this yes, approve now';
    expect(own(body, [{ start: 13, end: 25 }])).toBe('look at this | now');
  });
});

describe('wordsInOwnText', () => {
  it('returns the verbatim span from the body', () => {
    expect(wordsInOwnText('Yes   to 1,\nno to 2', 'yes to 1')).toBe('Yes   to 1');
  });
  it('refuses words in quoted, pasted or forwarded text', () => {
    expect(wordsInOwnText('> yes, approve', 'yes, approve')).toBeNull();
    expect(wordsInOwnText('She wrote: "yes, approve"', 'yes, approve')).toBeNull();
    expect(wordsInOwnText('x yes, approve', 'yes, approve', [{ start: 2, end: 14 }])).toBeNull();
  });
  it('refuses words not in the message, empty or too long', () => {
    expect(wordsInOwnText('what needs me?', 'the owner says yes')).toBeNull();
    expect(wordsInOwnText('yes', '   ')).toBeNull();
    expect(wordsInOwnText('yes', 'y'.repeat(501))).toBeNull();
  });
});

describe('anchorOk', () => {
  it('needs no anchor for a list of one', () => {
    expect(anchorOk('yes', { position: 1 }, 1)).toBe(true);
  });
  it('takes the number, the card ref or an all word', () => {
    expect(anchorOk('yes to 2', { position: 2 }, 3)).toBe(true);
    expect(anchorOk('#2 yes', { position: 2 }, 3)).toBe(true);
    expect(anchorOk('no. 2 ok', { position: 2 }, 3)).toBe(true);
    expect(anchorOk('approve GWP-12', { position: 3, cardRef: 'GWP-12' }, 3)).toBe(true);
    expect(anchorOk('yes to all', { position: 3 }, 3)).toBe(true);
    expect(anchorOk('both fine', { position: 1 }, 2)).toBe(true);
  });
  it('refuses a bare yes on a list of several, or another number', () => {
    expect(anchorOk('yes', { position: 1 }, 2)).toBe(false);
    expect(anchorOk('yes to 1', { position: 2 }, 2)).toBe(false);
    expect(anchorOk('yes to 12', { position: 1 }, 2)).toBe(false);
    expect(anchorOk('approve GWP-120', { position: 1, cardRef: 'GWP-12' }, 2)).toBe(false);
  });
});

describe('choiceInWords', () => {
  it('approve needs a yes marker or the approve label', () => {
    expect(choiceInWords('yes please', 'approve')).toEqual({ ok: true });
    expect(choiceInWords('go ahead', 'approve')).toEqual({ ok: true });
    expect(choiceInWords('finish anyway', 'approve', { approve: ['Finish anyway'] })).toEqual({ ok: true });
    expect(choiceInWords('what is it?', 'approve')).toEqual({ ok: false, code: 'choice_not_in_words' });
  });
  it('reject needs a no marker', () => {
    expect(choiceInWords('no, not now', 'reject')).toEqual({ ok: true });
    expect(choiceInWords("don't", 'reject')).toEqual({ ok: true });
    expect(choiceInWords('yes', 'reject')).toEqual({ ok: false, code: 'choice_not_in_words' });
  });
  it('words with yes and no are ambiguous', () => {
    expect(choiceInWords('yes, no, I mean', 'approve')).toEqual({ ok: false, code: 'ambiguous' });
  });
  it('an option needs its label or id', () => {
    const option = { id: 'retry', label: 'Retry it' };
    expect(choiceInWords('retry it please', 'option:retry', { option })).toEqual({ ok: true });
    expect(choiceInWords('yes', 'option:retry', { option })).toEqual({
      ok: false,
      code: 'choice_not_in_words',
    });
  });
  it('does not take a marker inside a word', () => {
    expect(choiceInWords('nobody knows', 'reject')).toEqual({ ok: false, code: 'choice_not_in_words' });
    expect(choiceInWords('yesterday', 'approve')).toEqual({ ok: false, code: 'choice_not_in_words' });
  });
});

const gate = (subkind: string | null, kind = 'approval', data: unknown = {}, resolution = 'approved') =>
  ownerWordGate({ kind, subkind, data, dismissOnlyCloses: false, resolution });

describe('ownerWordGate (AC: passkey-only categories are refused on the owner word path)', () => {
  it('refuses each owner-only category with its category', () => {
    expect(gate('ship_release')).toMatchObject({
      ok: false,
      category: 'production_release',
      code: 'needs_passkey',
    });
    expect(gate('deploy_secret', 'alert')).toMatchObject({ ok: false, category: 'secrets' });
    expect(gate('budget_paused', 'alert')).toMatchObject({ ok: false, category: 'spending' });
    expect(gate('leftover_containers', 'alert')).toMatchObject({ ok: false, category: 'deletion' });
    expect(gate('definition')).toMatchObject({ ok: false, category: 'members' });
    expect(gate('ceo_permission')).toMatchObject({ ok: false, category: 'own_rights' });
  });
  it('refuses them for a no as well', () => {
    expect(gate('ship_release', 'approval', {}, 'rejected')).toMatchObject({ ok: false });
    expect(gate('ceo_permission', 'approval', {}, 'rejected')).toMatchObject({
      ok: false,
      category: 'own_rights',
    });
  });
  it('refuses a recommendation with an owner-only class', () => {
    expect(gate('ceo_recommendation', 'approval', { class: 'ceo.policy' })).toMatchObject({
      ok: false,
      category: 'own_rights',
    });
    expect(gate('ceo_recommendation', 'approval', { class: 'agent.hire' })).toMatchObject({
      ok: false,
      category: 'access_rights',
    });
  });
  const clean = { category: null, reservedKey: null, devopsProduction: false };
  it("allows Ada's repair and other listed recommendations", () => {
    expect(
      gate('ceo_recommendation', 'approval', { class: 'devops.ada_repair', ownerOnlyFacts: clean }),
    ).toEqual({ ok: true });
    expect(gate('ceo_recommendation', 'approval', { class: 'card.release', ownerOnlyFacts: clean })).toEqual({
      ok: true,
    });
    expect(
      gate('ceo_recommendation', 'approval', { class: 'devops.request', ownerOnlyFacts: clean }),
    ).toEqual({
      ok: true,
    });
  });
  it('refuses a destructive DevOps recommendation by its stored reserved key', () => {
    const destructive = { category: null, reservedKey: 'devops_destructive', devopsProduction: false };
    expect(
      gate('ceo_recommendation', 'approval', { class: 'devops.request', ownerOnlyFacts: destructive }),
    ).toMatchObject({ ok: false, category: 'deletion', code: 'needs_passkey' });
    expect(
      gate('ceo_recommendation', 'approval', {
        class: 'devops.request',
        ownerOnlyFacts: { ...destructive, devopsProduction: true },
      }),
    ).toMatchObject({ ok: false, category: 'production_devops' });
    // refused for a no as well
    expect(
      gate(
        'ceo_recommendation',
        'approval',
        { class: 'devops.request', ownerOnlyFacts: destructive },
        'rejected',
      ),
    ).toMatchObject({ ok: false, category: 'deletion' });
  });
  it('takes a reserved key the server passes as well', () => {
    expect(
      ownerWordGate({
        kind: 'approval',
        subkind: 'ceo_recommendation',
        data: { class: 'devops.request', ownerOnlyFacts: clean },
        dismissOnlyCloses: false,
        resolution: 'approved',
        reservedKey: 'devops_destructive',
      }),
    ).toMatchObject({ ok: false, category: 'deletion' });
  });
  it("refuses a recommendation whose stored floor is owner-only (a target item's category)", () => {
    expect(
      gate('ceo_recommendation', 'approval', {
        class: 'desk.answer_question',
        ownerOnlyFacts: { ...clean, category: 'spending' },
      }),
    ).toMatchObject({ ok: false, category: 'spending' });
  });
  it('refuses a recommendation without stored facts (older items) or with unreadable ones', () => {
    expect(gate('ceo_recommendation', 'approval', { class: 'devops.request' })).toMatchObject({
      ok: false,
      category: 'unknown',
    });
    expect(
      gate('ceo_recommendation', 'approval', {
        class: 'card.release',
        ownerOnlyFacts: { ...clean, category: 'not_a_category' },
      }),
    ).toMatchObject({ ok: false, category: 'unknown' });
    expect(
      gate('ceo_recommendation', 'approval', {
        class: 'card.release',
        ownerOnlyFacts: { ...clean, reservedKey: 3 },
      }),
    ).toMatchObject({ ok: false, category: 'unknown' });
  });
  it('allows a design approval, finish anyway and the merges that need no passkey', () => {
    expect(gate('approval_step', 'approval', { design: {} })).toEqual({ ok: true });
    expect(gate('requirement_gap')).toEqual({ ok: true });
    expect(gate('finalize_failed', 'alert')).toEqual({ ok: true });
    expect(gate('manual_qa', 'question')).toEqual({ ok: true });
  });
  it('a large merge and a code approval step follow decision D1, bound to the shown commit', () => {
    const want = OWNER_WORD_MAY_APPROVE_BOUND_MERGES
      ? { ok: true, boundMerge: true }
      : { ok: false, category: 'merge_passkey', code: 'needs_passkey' };
    expect(gate('large_merge')).toEqual(want);
    expect(gate('approval_step', 'approval', {})).toEqual(want);
    expect(gate('large_merge', 'approval', {}, 'rejected')).toEqual({ ok: true });
  });
  it('refuses a test release, grants, standing orders and unknown items', () => {
    expect(gate('deploy_release', 'approval', { ownerOnly: false })).toMatchObject({
      ok: false,
      category: 'production_release',
    });
    expect(gate('devops')).toMatchObject({ ok: false, category: 'access_rights' });
    expect(gate('standing_order')).toMatchObject({ ok: false, category: 'own_rights' });
    expect(gate('gate')).toMatchObject({ ok: false, category: 'own_rights' });
    expect(gate('workstation_hold')).toMatchObject({ ok: false, category: 'unknown' });
    expect(gate('no_such_subkind')).toMatchObject({ ok: false, category: 'unknown' });
  });
  it('ceo_decision: acknowledge or dismiss only', () => {
    expect(gate('ceo_decision', 'alert', {}, 'acknowledged')).toEqual({ ok: true });
    expect(gate('ceo_decision', 'alert', {}, 'approved')).toMatchObject({ ok: false });
  });
  it('classifies every listed sub-kind and never allows what the owner-only floor holds', () => {
    for (const subkind of Object.keys(DESK_SUBKIND_LEVEL)) {
      for (const kind of ['approval', 'alert', 'question']) {
        const r = gate(subkind, kind);
        const floor = ownerOnlyOf({ cls: '', item: { kind, subkind, data: {} } });
        if (floor) expect(r, `${kind}/${subkind}`).toMatchObject({ ok: false, category: floor });
      }
    }
  });
  it('says needs your passkey with the link', () => {
    expect(ownerWordPasskeyText('Ship 1.2', 'production_release', 'abc')).toBe(
      '"Ship 1.2" needs your passkey (Releases and deploys to production or a live environment). Open it: /desk/abc',
    );
  });
});

describe('schemas', () => {
  it('owner_word and desk_present ops parse', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(
      CeoRpcSchema.safeParse({ op: 'owner_word', message: id, item: id, choice: 'approve', words: 'yes' })
        .success,
    ).toBe(true);
    expect(
      CeoRpcSchema.safeParse({ op: 'owner_word', item: id, choice: 'option:retry', words: 'retry' }).success,
    ).toBe(true);
    expect(
      CeoRpcSchema.safeParse({ op: 'owner_word', item: id, choice: 'whatever', words: 'x' }).success,
    ).toBe(false);
    expect(CeoRpcSchema.safeParse({ op: 'desk_present', items: [id] }).success).toBe(true);
  });
  it('chat.send takes paste ranges', () => {
    const r = BrowserChatSendSchema.safeParse({
      type: 'chat.send',
      threadId: '00000000-0000-4000-8000-000000000001',
      body: 'x',
      clientMsgId: 'c',
      pasted: [{ start: 0, end: 1 }],
    });
    expect(r.success).toBe(true);
  });
});
