import { describe, expect, it } from 'vitest';
import {
  addableStarter,
  completeUploadPlan,
  firstCardIntakes,
  PLAN_MAX_FIRST_CARDS,
  STARTERS,
  starterById,
  starterSchema,
  WEB_GAME_FIRST_CARD,
  WEB_GAME_SHELL_NOTE,
  withWebGameFirstCard,
} from '../src/index.ts';

describe('the addLater field of a starter', () => {
  it('only capacitor-web-game may be added to an existing repository', () => {
    expect(STARTERS.filter((s) => s.addLater).map((s) => s.id)).toEqual(['capacitor-web-game']);
    expect(starterById('capacitor-web-game').addLater).toEqual({
      personal: ['game'],
      keepExisting: ['README.md'],
    });
  });

  it('every keepExisting entry is the path of a write step', () => {
    for (const s of STARTERS.filter((x) => x.addLater)) {
      const written = s.create.steps.flatMap((st) => (st.kind === 'write' ? [st.path] : []));
      for (const p of s.addLater?.keepExisting ?? []) expect(written).toContain(p);
    }
  });

  it('the schema refuses addLater on the empty repository, an unknown keepExisting path and a nested personal folder', () => {
    const empty = starterById('empty');
    expect(starterSchema.safeParse({ ...empty, addLater: { personal: ['game'] } }).success).toBe(false);
    const web = starterById('capacitor-web-game');
    expect(
      starterSchema.safeParse({ ...web, addLater: { personal: ['game'], keepExisting: ['nope.md'] } })
        .success,
    ).toBe(false);
    expect(starterSchema.safeParse({ ...web, addLater: { personal: ['game/x'] } }).success).toBe(false);
    expect(starterSchema.safeParse({ ...web, addLater: { personal: ['..'] } }).success).toBe(false);
    expect(starterSchema.safeParse({ ...web, addLater: { personal: [] } }).success).toBe(false);
    expect(starterSchema.safeParse({ ...web, addLater: { personal: ['game'], extra: 1 } }).success).toBe(
      false,
    );
  });

  it('addableStarter names the starter and why it is refused', () => {
    expect(addableStarter('capacitor-web-game')).toBe(starterById('capacitor-web-game'));
    expect(addableStarter('nextjs')).toEqual({
      refused:
        "'nextjs' cannot be added to an existing repository: the stack catalogue does not allow it (starters that can: capacitor-web-game)",
    });
    expect(addableStarter('nope')).toEqual({ refused: "'nope' is not a starter in the stack catalogue" });
  });
});

describe('the first card of a project from an uploaded web game', () => {
  const WS = '4f9c2d1e-6b7a-4c3d-9e8f-0a1b2c3d4e52';
  const FACTS = { workstationId: WS, computerName: 'Pat', repoOwner: null, takenKeys: [], seats: null };
  const answer = {
    kind: 'upload_plan' as const,
    name: 'Farm Memory',
    key: 'FARM',
    crew: { preset: 'product', reason: 'A small team.' },
    firstCards: [{ title: 'Add a sound switch', description: 'Children can turn the sound off.' }],
  };

  it('completeUploadPlan puts the web-game card first and keeps the cards Ada wrote', () => {
    const r = completeUploadPlan(answer as never, FACTS as never, {
      uploadId: '4f9c2d1e-6b7a-4c3d-9e8f-0a1b2c3d4e51',
      game: null,
    });
    if (!r.ok) throw new Error(r.reason);
    expect(r.plan.firstCards).toEqual([WEB_GAME_FIRST_CARD, answer.firstCards[0]]);
    // the person sees plain words only
    expect(WEB_GAME_FIRST_CARD.description).not.toContain('aom');
  });

  it('withWebGameFirstCard moves an existing card of that title first and never exceeds the limit', () => {
    const other = { title: 'Other', description: '' };
    const own = { title: 'turn the game into an app', description: 'mine' };
    expect(withWebGameFirstCard([other, own])).toEqual([own, other]);
    expect(withWebGameFirstCard([own, other])).toEqual([own, other]);
    const full = Array.from({ length: PLAN_MAX_FIRST_CARDS }, (_, i) => ({
      title: `c${i}`,
      description: '',
    }));
    const out = withWebGameFirstCard(full);
    expect(out).toHaveLength(PLAN_MAX_FIRST_CARDS);
    expect(out[0]).toEqual(WEB_GAME_FIRST_CARD);
  });

  it('firstCardIntakes adds the builder note to the web-game card of an upload project only', () => {
    const cards = [{ title: 'Other', description: 'x' }, WEB_GAME_FIRST_CARD];
    const up = firstCardIntakes(cards, true);
    expect(up[0]).toEqual({ title: 'Other', text: 'x' });
    expect(up[1]?.text).toBe(`${WEB_GAME_FIRST_CARD.description}\n\n${WEB_GAME_SHELL_NOTE}`);
    expect(up[1]?.text).toContain('aom starter add capacitor-web-game');
    expect(up[1]?.text).toContain('store notice from store-check/rules.json (report.notice) to README.md');
    expect(firstCardIntakes(cards, false)).toEqual([
      { title: 'Other', text: 'x' },
      { title: WEB_GAME_FIRST_CARD.title, text: WEB_GAME_FIRST_CARD.description },
    ]);
    // no card of that title: the first card carries it
    expect(firstCardIntakes([{ title: 'A', description: '' }], true)[0]?.text).toBe(WEB_GAME_SHELL_NOTE);
  });
});
