import { HeldItemSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { holdBody, holdKindLabel, plainHoldSummary } from '../src/commands/workstation-holds.ts';
import { heldDenyCommand } from '../src/commands/workstation-notices.ts';

describe('the plain words of a hold', () => {
  const P = '0192f3a0-0000-7000-8000-000000000077';
  it('names the project in an env.ensure summary instead of its id', () => {
    expect(plainHoldSummary(`prepare the environment of project ${P} with installs`, P, 'Toy shop')).toBe(
      'prepare the environment of project Toy shop with installs',
    );
  });
  it('keeps the summary when the project or its name is not known', () => {
    expect(plainHoldSummary(`prepare ${P}`, null, 'Toy shop')).toBe(`prepare ${P}`);
    expect(plainHoldSummary(`prepare ${P}`, P, null)).toBe(`prepare ${P}`);
  });
  it('labels every kind code in plain words', () => {
    expect(holdKindLabel('env.ensure')).toBe('preparing an environment');
    expect(holdKindLabel('devops.task')).toBe('a DevOps task');
  });
});

/** Grouped approvals: one Desk item for a group, listing every step one yes runs. */
describe('the Desk text of a grouped hold', () => {
  const group = {
    members: [
      { id: 'abcdef1234', kind: 'env.ensure', summary: 'prepare' },
      { id: 'abcdef5678', kind: 'devops.task', summary: 'DevOps' },
    ],
    actions: [
      'install Node.js 22.23.5 (checksum-verified download)',
      'install dependencies of App (pnpm install)',
    ],
    ranWithout: ['App cloned at ~/code/app'],
    shiftIds: [],
  };

  it('lists the actions in order and what runs without a yes', () => {
    expect(holdBody({ summary: 'Set up App: install Node.js 22.23.5', group })).toBe(
      [
        'Set up App: install Node.js 22.23.5',
        '',
        'What it runs (one yes for exactly these steps):',
        '1. install Node.js 22.23.5 (checksum-verified download)',
        '2. install dependencies of App (pnpm install)',
        '',
        'Runs without your yes:',
        '- App cloned at ~/code/app',
      ].join('\n'),
    );
    expect(holdKindLabel('group')).toBe('setting up a project (several steps)');
  });

  it('a single hold keeps its summary as the text', () => {
    expect(holdBody({ summary: 'deploy' })).toBe('deploy');
  });

  it('the shared item keeps a valid group and drops an invalid one (never the item)', () => {
    const base = {
      id: 'g0123abcde',
      kind: 'group',
      summary: 's',
      commandHash: 'a'.repeat(64),
      createdAt: '2026-12-02T10:00:00.000Z',
      expiresAt: '2026-12-03T10:00:00.000Z',
    };
    expect(HeldItemSchema.parse({ ...base, group }).group?.actions).toHaveLength(2);
    const bad = HeldItemSchema.parse({ ...base, group: { members: 'x' } });
    expect(bad.id).toBe('g0123abcde');
    expect(bad.group).toBeUndefined();
  });

  it('a group id gets a deny command like any held item', () => {
    expect(heldDenyCommand('held:g0123abcd', 'guildwise-runner approve g0123abcd')).toBe(
      'guildwise-runner deny g0123abcd',
    );
  });
});
