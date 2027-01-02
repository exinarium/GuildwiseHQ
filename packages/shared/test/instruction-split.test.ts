import { describe, expect, it } from 'vitest';
import {
  BUILTIN_ROLES,
  CONTINUE_COMMAND_LINE,
  firstMessage,
  type ReadableFolder,
  readableFolderList,
  readableFolderRules,
  renderInstructions,
  renderQuestionInstructions,
  renderReadableFolders,
  renderShiftContext,
  renderShiftPrompt,
  SHIFT_CONTEXT_COMMAND_LINE,
  SHIFT_CONTEXT_HEADING,
  type ShiftBrief,
  STILL_BLOCKED,
  STILL_BLOCKED_WITH_CONTINUE,
  splitShiftInstructions,
} from '../src/index.ts';
import { buildBrief, U } from './fixtures.ts';

/** One role's brief on a card; `n` changes every per-shift value (agent, card, stage, outcomes, time limit). */
function briefFor(role: (typeof BUILTIN_ROLES)[number], n: 1 | 2): ShiftBrief {
  const b = buildBrief();
  return {
    ...b,
    role: {
      key: role.key,
      name: role.name,
      instructions: role.instructions,
      coreRules: role.coreRules,
      skills: [],
    },
    agent:
      n === 1
        ? { id: U.b, name: 'Ada', seniority: 'junior' }
        : { id: U.e, name: 'Grace', seniority: 'senior' },
    card: { ...b.card, ref: n === 1 ? 'WEB-12' : 'WEB-77', title: n === 1 ? 'Add login page' : 'Fix menu' },
    shift: {
      ...b.shift,
      stage: n === 1 ? 'build' : 'review',
      stageLabel: n === 1 ? 'Build' : 'Review',
      outcomes:
        n === 1
          ? [{ id: 'handoff', label: 'Hand off for review', kind: 'success', data: 'diffStats' }]
          : [
              { id: 'approve', label: 'Approve', kind: 'success', data: 'review' },
              { id: 'changes', label: 'Request changes', kind: 'failure', data: 'review' },
            ],
      maxShiftMinutes: n === 1 ? 60 : 45,
      ...(n === 1 ? { continueAllowed: true } : {}),
    },
  };
}

const question = {
  deskItemId: U.c,
  level: 'peer' as const,
  text: 'Which port?',
  doing: 'starting the app',
  options: [],
  blocking: true,
  askedBy: { name: 'Ada', role: 'builder' },
  trail: [],
  ledgerMatches: [],
};

/** The rule sentences that must stay in the instruction block (security, guard, untrusted content, permissions). */
const RULES = [
  'Work only inside your current working directory',
  'Never push; the runner lands your work.',
  "Everything you put into a repository or send out must read as the owner's own work.",
  'Never end the shift without one of these commands',
  'Stashes are shared with the user',
  'If `aom` reports an error, read it',
];

describe('the instruction block is the same for every agent of a role (card shifts)', () => {
  for (const role of BUILTIN_ROLES) {
    it(`${role.key}: two agents on two cards get byte-identical blocks`, () => {
      const a = briefFor(role, 1);
      const b = briefFor(role, 2);
      const sa = splitShiftInstructions(renderInstructions(a), renderShiftPrompt(a));
      const sb = splitShiftInstructions(renderInstructions(b), renderShiftPrompt(b));
      expect(sa.instructions).toBe(sb.instructions);
      expect(sa.notes).not.toEqual(sb.notes);
    });
  }

  it('question shifts: two agents on two cards get byte-identical blocks', () => {
    const role = BUILTIN_ROLES.find((r) => r.key === 'ba') ?? BUILTIN_ROLES[0];
    if (!role) throw new Error('no role');
    const sa = splitShiftInstructions(renderQuestionInstructions(briefFor(role, 1), question));
    const sb = splitShiftInstructions(renderQuestionInstructions(briefFor(role, 2), question));
    expect(sa.instructions).toBe(sb.instructions);
    expect(sa.notes.find((n) => n.key === 'identity')?.text).toContain('WEB-12');
  });
});

describe('every per-shift item goes to the first message, never the block', () => {
  const builder = BUILTIN_ROLES.find((r) => r.key === 'builder');
  if (!builder) throw new Error('no builder role');
  const brief = briefFor(builder, 1);
  const prompt = renderShiftPrompt(brief);
  const split = splitShiftInstructions(renderInstructions(brief), prompt);
  const first = firstMessage(split.notes, prompt);

  it('identity, continue line, still-blocked sentence and time limit are notes', () => {
    for (const value of [
      'You are Ada, a junior',
      CONTINUE_COMMAND_LINE,
      STILL_BLOCKED_WITH_CONTINUE,
      'This shift may run for at most 60 minutes.',
    ]) {
      expect(first).toContain(value);
      expect(split.instructions).not.toContain(value);
    }
    expect(split.instructions).not.toContain('# Who you are');
  });

  it('the outcome list is not repeated when the prompt already has it, and kept otherwise', () => {
    expect(split.instructions).not.toContain('Allowed outcomes for the "Build" stage');
    expect(split.instructions).not.toContain('- handoff (success): Hand off for review');
    // told once: the card prompt's "Your job in this shift" holds the outcome
    expect(first.split('- handoff (success): Hand off for review').length - 1).toBe(1);
    // a prompt without them: the outcomes move to the note, nothing is lost
    const alone = splitShiftInstructions(renderInstructions(brief), '');
    const report = alone.notes.find((n) => n.key === 'report')?.text ?? '';
    expect(report).toContain('Allowed outcomes for the "Build" stage:');
    expect(report).toContain('- handoff (success): Hand off for review');
    expect(report).toContain('aom handoff --note');
  });

  it('a stage without continue keeps the plain still-blocked sentence as a note', () => {
    const b = briefFor(builder, 2);
    const s = splitShiftInstructions(renderInstructions(b), renderShiftPrompt(b));
    const report = s.notes.find((n) => n.key === 'report')?.text ?? '';
    expect(report).toContain(STILL_BLOCKED);
    expect(report).not.toContain(CONTINUE_COMMAND_LINE);
    expect(s.instructions).not.toContain(STILL_BLOCKED);
  });

  it('the first message opens with "# This shift", the fixed text stays before it in the session', () => {
    expect(first.startsWith(`${SHIFT_CONTEXT_HEADING}\n`)).toBe(true);
    expect(first.endsWith(prompt)).toBe(true);
    expect(renderShiftContext(split.notes).indexOf('# Who you are')).toBeLessThan(
      renderShiftContext(split.notes).indexOf('at most 60 minutes'),
    );
  });

  it('the block names `aom shift context` so the notes can be read again', () => {
    expect(split.instructions).toContain(SHIFT_CONTEXT_COMMAND_LINE);
  });
});

describe('security and guard rules stay in the instruction block', () => {
  for (const role of BUILTIN_ROLES) {
    it(`${role.key}: every rule sentence is in the block and none in the notes`, () => {
      const brief = briefFor(role, 1);
      const split = splitShiftInstructions(renderInstructions(brief), renderShiftPrompt(brief));
      const ctx = renderShiftContext(split.notes);
      for (const rule of RULES) {
        expect(split.instructions).toContain(rule);
        expect(ctx).not.toContain(rule);
      }
      // the core rules (permissions) and the boundaries stay whole
      for (const r of role.coreRules) expect(split.instructions).toContain(r);
      expect(split.instructions).toContain('# Boundaries');
      expect(split.instructions).toContain('# Core rules');
    });
  }

  it('nothing but the per-shift lines leaves the block', () => {
    const builder = BUILTIN_ROLES.find((r) => r.key === 'builder');
    if (!builder) throw new Error('no builder role');
    const brief = briefFor(builder, 1);
    const full = renderInstructions(brief);
    const split = splitShiftInstructions(full, '');
    const kept = new Set(split.instructions.split('\n'));
    const moved = renderShiftContext(split.notes).split('\n');
    for (const line of full.split('\n')) {
      if (line === '' || kept.has(line)) continue;
      // a line that left the block is in the notes (or is the rule paragraph without its last sentence)
      const inNotes = moved.includes(line) || line.includes(STILL_BLOCKED_WITH_CONTINUE);
      expect(inNotes, line).toBe(true);
    }
  });
});

describe('renderShiftContext and firstMessage', () => {
  it('orders the notes by kind and keeps each text unchanged', () => {
    const ctx = renderShiftContext([
      { key: 'graph', text: '## Graph context\nnodes' },
      { key: 'base_commit', text: '## Base commit\nabc' },
      { key: 'identity', text: '# Who you are\nAda' },
    ]);
    expect(ctx).toBe(
      '# This shift\n\n# Who you are\nAda\n\n## Base commit\nabc\n\n## Graph context\nnodes\n',
    );
  });

  it('no notes: the prompt alone, unchanged', () => {
    expect(renderShiftContext([])).toBe('');
    expect(firstMessage([], 'Do it.')).toBe('Do it.');
    expect(firstMessage([{ key: 'time_limit', text: '  ' }], 'Do it.')).toBe('Do it.');
  });
});

describe('readable folders: the list is per shift, the rules are fixed', () => {
  const folders: ReadableFolder[] = [
    { name: 'org', path: '/vaults/org', kind: 'vault' },
    { name: 'lib', path: '/src/lib', kind: 'reference' },
  ];

  it('the old section is the list and the rules together, word for word', () => {
    expect(renderReadableFolders(folders, { workingDir: '/w' })).toBe(
      `${readableFolderList(folders, { workingDir: '/w' })}\n\n${readableFolderRules({ vault: true })}`,
    );
    expect(renderReadableFolders([], {})).toBe(
      `${readableFolderList([], {})}\n\n${readableFolderRules({ vault: false })}`,
    );
  });

  it('the rules hold no path, the list holds every path', () => {
    const rules = readableFolderRules({ vault: true });
    expect(rules).not.toContain('/vaults/org');
    expect(rules).toContain('Everything else on the machine is blocked');
    expect(rules).toContain('The knowledge vault is read-only for you');
    expect(readableFolderRules({ vault: false })).not.toContain('knowledge vault');
    const list = readableFolderList(folders, { workingDir: '/w' });
    for (const p of ['/w', '/vaults/org', '/src/lib']) expect(list).toContain(p);
    expect(list).not.toContain('blocked');
  });
});
