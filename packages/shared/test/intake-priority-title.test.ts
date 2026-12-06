import { describe, expect, it } from 'vitest';
import {
  BOARD_PRIORITY_SCALE,
  CARD_PRIORITY_LEVELS,
  CardDraftPatchSchema,
  CardDraftSchema,
  type ChatContext,
  ChatContextSchema,
  DEFAULT_CARD_PRIORITY,
  describePriorityScale,
  IntakeTitleSchema,
  type PriorityScale,
  priorityName,
  renderChatInstructions,
  renderSpecCardInstructions,
  resolvePriority,
  SpecCardDataSchema,
  SpecCardSplitChildSchema,
  type SpecCardTask,
  SpecCardTaskSchema,
  stripTitlePrefix,
} from '../src/index.ts';

/** A board whose scale is High 2 / Medium 3 / Low 4 (the card's example), injected. */
const threeLevels: PriorityScale = {
  levels: [
    { key: 'high', label: 'High', value: 2 },
    { key: 'medium', label: 'Medium', value: 3 },
    { key: 'low', label: 'Low', value: 4 },
  ],
  default: 3,
};

describe('the board priority scale', () => {
  it('is the four levels the board shows, with the card default', () => {
    expect(CARD_PRIORITY_LEVELS.map((l) => [l.label, l.value])).toEqual([
      ['Urgent', 1],
      ['High', 3],
      ['Normal', 5],
      ['Low', 8],
    ]);
    expect(BOARD_PRIORITY_SCALE.default).toBe(DEFAULT_CARD_PRIORITY);
    expect(BOARD_PRIORITY_SCALE.levels).toHaveLength(4);
  });

  it('resolves labels by the scale it is given, never a fixed table', () => {
    expect(resolvePriority('Medium', threeLevels)).toEqual({ ok: true, value: 3 });
    expect(resolvePriority('high', threeLevels)).toEqual({ ok: true, value: 2 });
    expect(resolvePriority(' LOW ', threeLevels)).toEqual({ ok: true, value: 4 });
    // On this board Medium is an alias of Normal; High is 3.
    expect(resolvePriority('Medium', BOARD_PRIORITY_SCALE)).toEqual({ ok: true, value: 5 });
    expect(resolvePriority('High', BOARD_PRIORITY_SCALE)).toEqual({ ok: true, value: 3 });
    expect(resolvePriority('urgent', BOARD_PRIORITY_SCALE)).toEqual({ ok: true, value: 1 });
    expect(resolvePriority('critical', BOARD_PRIORITY_SCALE)).toEqual({ ok: true, value: 1 });
    expect(resolvePriority('lowest', BOARD_PRIORITY_SCALE)).toEqual({ ok: true, value: 8 });
  });

  it('prefers an exact label over an alias', () => {
    const scale: PriorityScale = {
      levels: [
        { key: 'a', label: 'Normal', value: 5, aliases: ['medium'] },
        { key: 'b', label: 'Medium', value: 4 },
      ],
      default: 5,
    };
    expect(resolvePriority('medium', scale)).toEqual({ ok: true, value: 4 });
  });

  it('accepts numbers 1-9 as written and refuses anything else with the scale listed', () => {
    expect(resolvePriority(7, BOARD_PRIORITY_SCALE)).toEqual({ ok: true, value: 7 });
    expect(resolvePriority('2', BOARD_PRIORITY_SCALE)).toEqual({ ok: true, value: 2 });
    const zero = resolvePriority(0, BOARD_PRIORITY_SCALE);
    expect(zero.ok).toBe(false);
    const bad = resolvePriority('Whenever', BOARD_PRIORITY_SCALE);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('Urgent (also: critical, highest) = 1');
  });

  it('describes the scale and names a stored number', () => {
    expect(describePriorityScale(BOARD_PRIORITY_SCALE)).toBe(
      'Urgent (also: critical, highest) = 1, High = 3, Normal (also: medium) = 5, Low (also: lowest) = 8; default Normal = 5',
    );
    expect(priorityName(BOARD_PRIORITY_SCALE, 3)).toBe('High (3)');
    expect(priorityName(BOARD_PRIORITY_SCALE, 4)).toBe('4');
  });
});

describe('the TITLE: prefix', () => {
  it('is removed once at the start, in any case and spacing', () => {
    expect(stripTitlePrefix('TITLE: Fix login')).toBe('Fix login');
    expect(stripTitlePrefix('title:   X')).toBe('X');
    expect(stripTitlePrefix('TITLE:X')).toBe('X');
    expect(stripTitlePrefix('  Title :  X ')).toBe('X');
    expect(stripTitlePrefix('TITLE: TITLE: x')).toBe('TITLE: x');
  });

  it('leaves text later in the title alone', () => {
    expect(stripTitlePrefix('Fix TITLE: parsing')).toBe('Fix TITLE: parsing');
    expect(stripTitlePrefix('A TITLE: B')).toBe('A TITLE: B');
    expect(stripTitlePrefix('Titles: list them')).toBe('Titles: list them');
  });

  it('refuses a title that is empty after the strip', () => {
    expect(IntakeTitleSchema.safeParse('TITLE:').success).toBe(false);
    expect(IntakeTitleSchema.safeParse('  title:  ').success).toBe(false);
    expect(IntakeTitleSchema.safeParse('').success).toBe(false);
    expect(IntakeTitleSchema.safeParse('x'.repeat(301)).success).toBe(false);
  });
});

describe('the intake draft schemas', () => {
  it('strip the prefix on create and on update (the transform survives omit().partial())', () => {
    expect(CardDraftSchema.parse({ title: 'TITLE: Fix login' }).title).toBe('Fix login');
    expect(CardDraftPatchSchema.parse({ title: 'title:Fix login' }).title).toBe('Fix login');
    expect(CardDraftPatchSchema.parse({}).title).toBeUndefined();
    expect(CardDraftSchema.safeParse({ title: 'TITLE:' }).success).toBe(false);
    expect(CardDraftPatchSchema.safeParse({ title: 'TITLE:' }).success).toBe(false);
  });

  it('take a priority as a number or a label, and docsNeeded', () => {
    const d = CardDraftSchema.parse({ title: 't', priority: 'Medium', docsNeeded: true });
    expect(d.priority).toBe('Medium');
    expect(d.docsNeeded).toBe(true);
    expect(CardDraftSchema.parse({ title: 't', priority: 3 }).priority).toBe(3);
    expect(CardDraftSchema.safeParse({ title: 't', priority: 12 }).success).toBe(false);
    expect(CardDraftPatchSchema.parse({ docsNeeded: false }).docsNeeded).toBe(false);
    expect(CardDraftPatchSchema.parse({}).docsNeeded).toBeUndefined();
  });

  it('the spec-card report and its split children take docsNeeded and priority, and strip the prefix', () => {
    const child = SpecCardSplitChildSchema.parse({
      title: 'TITLE: Web part',
      repo: 'web',
      priority: 'Low',
      docsNeeded: false,
    });
    expect(child.title).toBe('Web part');
    expect(child.priority).toBe('Low');
    expect(child.docsNeeded).toBe(false);
    expect(SpecCardSplitChildSchema.safeParse({ title: 'TITLE:', repo: 'web' }).success).toBe(false);
    const data = SpecCardDataSchema.parse({
      fields: { requirements: 'x' },
      docsNeeded: true,
      priority: 'Medium',
    });
    expect(data.docsNeeded).toBe(true);
    expect(data.priority).toBe('Medium');
    // Only these two keys is still not a report.
    expect(SpecCardDataSchema.safeParse({ docsNeeded: true, priority: 'High' }).success).toBe(false);
  });
});

describe('the scale in the prompts', () => {
  const intake: NonNullable<ChatContext['intake']> = {
    intakeId: '0192f3a0-0000-7000-8000-000000000001',
    mappedProjectKey: 'P4',
    projects: [{ key: 'P4', name: 'P4', repos: ['p4'] }],
    cards: [],
  } as never;
  const agent = { name: 'Bea', roleKey: 'ba', seniority: 'senior' } as const;

  it('the chat context carries an optional scale', () => {
    expect(ChatContextSchema.parse({ priorityScale: BOARD_PRIORITY_SCALE }).priorityScale).toEqual(
      BOARD_PRIORITY_SCALE,
    );
    expect(ChatContextSchema.parse({}).priorityScale).toBeUndefined();
  });

  it('an intake chat shows the scale and the rule only when the server sent it', () => {
    const withScale = renderChatInstructions(agent, {
      intake,
      priorityScale: BOARD_PRIORITY_SCALE,
    } as ChatContext);
    expect(withScale).toContain('## Priority and Docs needed');
    expect(withScale).toContain('Normal (also: medium) = 5');
    expect(withScale).toContain('leave priority out');
    const without = renderChatInstructions(agent, { intake } as ChatContext);
    expect(without).not.toContain("the board's scale");
  });

  it('a plain BA chat that creates cards shows it too', () => {
    const text = renderChatInstructions(agent, {
      projectKey: 'P4',
      priorityScale: threeLevels,
    } as ChatContext);
    expect(text).toContain('High = 2, Medium = 3, Low = 4; default Medium = 3');
    expect(renderChatInstructions(agent, { projectKey: 'P4' } as ChatContext)).not.toContain(
      "the board's scale",
    );
  });

  it('a spec_card shift shows the card values and the scale only when the task carries it', () => {
    const task: SpecCardTask = SpecCardTaskSchema.parse({
      cardId: '0192f3a0-0000-7000-8000-000000000002',
      ref: 'TOY-7',
      title: 'Reset link',
      cardType: 'bug',
      projectKey: 'TOY',
      fields: {},
      missing: ['requirements'],
      priorityScale: BOARD_PRIORITY_SCALE,
      priority: 5,
      docsNeeded: false,
    });
    const brief = { agent: { name: 'Ben' }, role: { instructions: 'Be a BA.', coreRules: [] } };
    const outcomes = [{ id: 'spec_card_done', label: 'done' }];
    const text = renderSpecCardInstructions(brief, task, outcomes, (o) => o.id);
    expect(text).toContain('The card has priority Normal (5) and Docs needed no now.');
    expect(text).toContain('"docsNeeded": true/false');
    expect(text).toContain('Split children inherit them');
    const old = renderSpecCardInstructions(
      brief,
      { ...task, priorityScale: undefined, priority: undefined, docsNeeded: undefined },
      outcomes,
      (o) => o.id,
    );
    expect(old).not.toContain('Docs needed and priority');
  });
});
