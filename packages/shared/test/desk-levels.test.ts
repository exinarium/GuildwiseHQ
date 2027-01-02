import { describe, expect, it } from 'vitest';
import { DeskItemDtoSchema } from '../src/api/desk.ts';
import {
  DESK_LEVEL_LABEL,
  DESK_LEVEL_TEXT,
  DeskLevelReason,
  deskLevelFields,
  levelOfReason,
} from '../src/desk/levels.ts';

describe('desk levels', () => {
  it('routine is only questions, plans, trusted tools, retries and notices', () => {
    const routine = DeskLevelReason.options.filter((r) => levelOfReason(r) === 'routine');
    expect(routine.sort()).toEqual(['notice', 'plan', 'question', 'retry', 'trusted_tool']);
  });

  it('has a sentence for every reason and the section 4 labels', () => {
    for (const r of DeskLevelReason.options) expect(DESK_LEVEL_TEXT[r]).toMatch(/\.$/);
    expect(DESK_LEVEL_LABEL.routine).toBe('Routine');
    expect(DESK_LEVEL_LABEL.passkey).toBe('Needs your passkey');
  });

  it('deskLevelFields gives the three DTO fields', () => {
    expect(deskLevelFields({ kind: 'question', subkind: null, data: null, dismissOnlyCloses: true })).toEqual(
      {
        level: 'routine',
        levelReason: 'question',
        levelText: DESK_LEVEL_TEXT.question,
      },
    );
  });

  it('the item DTO describes the level fields and rejects a level it does not know', () => {
    const shape = DeskItemDtoSchema.shape;
    expect(shape.level.safeParse('passkey').success).toBe(true);
    expect(shape.level.safeParse('trusted').success).toBe(false);
    expect(shape.levelReason.safeParse('merge').success).toBe(true);
    expect(shape.levelText.safeParse('x').success).toBe(true);
  });
});
