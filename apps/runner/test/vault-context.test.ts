import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyManagedSection,
  renderInstructions,
  renderShiftPrompt,
  renderStandingOrderBlock,
  renderTasteSeedSection,
  type ShiftBrief,
  TASTE_HEADER,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  mergeVaultContexts,
  readVaultContext,
  readVaultContexts,
  withVaultContexts,
} from '../src/vaults/context.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

describe('readVaultContext: the managed taste section', () => {
  it('strips the site-managed block from taste.md so the rules are not shown twice', async () => {
    const vaults = tmp();
    const root = join(vaults, 'v1');
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(join(root, 'projects', 'toy'), { recursive: true });
    const withBlock = applyManagedSection(
      `${TASTE_HEADER}- Prefer articles like "x" (rated useful).\n`,
      TASTE_HEADER,
      'seed',
      3,
      renderTasteSeedSection([{ text: 'Skip beginner tutorials', interestId: null }]),
    ).text;
    writeFileSync(join(root, 'projects', 'toy', 'taste.md'), withBlock);
    const ctx = await readVaultContext(vaults, { vaultId: 'v1', folder: 'projects/toy' } as never);
    expect(ctx?.taste).toContain('Prefer articles like "x"');
    expect(ctx?.taste).not.toContain('aom:section');
    expect(ctx?.taste).not.toContain('Skip beginner tutorials');
  });
});

describe('each standing order and each handoff once in what a shift receives', () => {
  const U = '0192f3a0-0000-7000-8000-000000000001';
  const ORDERS = [
    { title: 'Broke convention', body: 'Before handing off, compare your diff with the surrounding code.' },
    { title: 'No or weak tests', body: 'Write or update tests together with every code change.' },
  ];
  const NOTE = 'Planned the work; the design is in docs/x.md.';

  it('vault copy (dated) and ledger copy of the same orders, handoff also in the thread: each told once, in full', async () => {
    const vaults = tmp();
    const root = join(vaults, 'v1');
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(join(root, 'projects', 'toy'), { recursive: true });
    const vaultOnly = { title: 'Vault only', body: 'Written by hand in the vault.' };
    writeFileSync(
      join(root, 'standing-orders.md'),
      [...ORDERS.map((o, i) => ({ ...o, ...(i === 1 ? { reviewDate: '2027-03-01' } : {}) })), vaultOnly]
        .map((o) => renderStandingOrderBlock({ ...o, addedDay: '2026-12-22' }))
        .join(''),
    );
    const ctxs = await readVaultContexts(vaults, [{ vaultId: 'v1', kind: 'org', folder: 'projects/toy' }]);
    const brief = withVaultContexts(
      {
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
        project: {
          id: U,
          key: 'WEB',
          name: 'Web',
          workingBranch: 'main',
          e2eGlobs: [],
          architecturalGlobs: [],
        },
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
        thread: [{ authorName: 'Brian', kind: 'handoff', body: NOTE, at: '2027-01-01T10:00:00.000Z' }],
        standingOrders: ORDERS,
        ledger: [],
      } as unknown as ShiftBrief,
      ctxs,
    );
    const all = `${renderInstructions(brief)}\n${renderShiftPrompt(brief)}`;
    const count = (part: string) => all.split(part).length - 1;
    for (const o of ORDERS) expect(count(o.body)).toBe(1);
    expect(count(vaultOnly.body)).toBe(1);
    expect(count('_Review by 2027-03-01._')).toBe(1);
    expect(count(NOTE)).toBe(1);
  });

  it('two vaults holding the same dated block: the block is told once', async () => {
    const vaults = tmp();
    for (const [id, day] of [
      ['a', '2026-12-01'],
      ['b', '2026-12-22'],
    ] as const) {
      mkdirSync(join(vaults, id, '.git'), { recursive: true });
      writeFileSync(
        join(vaults, id, 'standing-orders.md'),
        renderStandingOrderBlock({ ...ORDERS[0]!, addedDay: day }),
      );
    }
    const ctxs = await readVaultContexts(vaults, [
      { vaultId: 'a', kind: 'project' },
      { vaultId: 'b', kind: 'org' },
    ] as never);
    const merged = mergeVaultContexts(ctxs);
    expect(
      merged?.standingOrders
        .map((o) => o.body)
        .join('\n')
        .split(ORDERS[0]!.body),
    ).toHaveLength(2);
  });
});
