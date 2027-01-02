import { deskDecisionFor } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { repoConflictChoices } from '../src/commands/card-escalation.ts';
import { hygieneConflictEvents, MAX_CONFLICT_ATTEMPTS } from '../src/commands/conflict-attempts.ts';
import type { Ctx } from '../src/context.ts';
import type { Tx } from '../src/db/tx.ts';
import { missingChoices } from '../src/desk/choices-guard.ts';

// A repository conflict (no card) that DevOps could not resolve waits on the Desk with stored choices, a recommended
// one and its reason, like the card variant; "Cancel the card" is left out because there is no card.

const ORG = '00000000-0000-4000-8000-0000000000aa';
const PROJECT = '00000000-0000-4000-8000-0000000000bb';

/** A transaction whose queries answer: the attempt count is over the limit, the project belongs to ORG. */
const fakeTx = {
  query: async (text: string) => ({
    rows: text.includes('devops_requests') ? [{ n: MAX_CONFLICT_ATTEMPTS }] : [{ org_id: ORG }],
  }),
} as unknown as Tx;

describe('repository conflict escalation', () => {
  it('stores resolved / retry, recommends retry with a one-line reason, and passes the creation guard', async () => {
    const events = await hygieneConflictEvents(
      {} as Ctx,
      fakeTx,
      { org_id: ORG, workstation_id: null },
      {
        repoId: '00000000-0000-4000-8000-0000000000cc',
        projectId: PROJECT,
        name: 'web',
        localPath: '/src/web',
        workingBranch: 'main',
      },
      'CONFLICT (content): src/a.ts',
    );
    expect(events).toHaveLength(1);
    const ev = events[0]!.event as { type: string; payload: Record<string, any> };
    expect(ev.type).toBe('DeskItemCreated');
    expect(ev.payload.subkind).toBe('conflict_unresolved');
    expect(ev.payload.options.map((o: { id: string }) => o.id)).toEqual(['resolved', 'retry']);
    expect(ev.payload.recommendation).toBe('retry');
    expect(ev.payload.recommendationReason).toMatch(/\S/);
    expect(ev.payload.recommendationReason).not.toContain('\n');
    expect(missingChoices(events[0]!)).toBeNull();

    const d = deskDecisionFor({
      kind: 'escalation',
      subkind: 'conflict_unresolved',
      status: 'open',
      blocking: false,
      isDecision: false,
      options: ev.payload.options,
      recommendation: ev.payload.recommendation,
      recommendationReason: ev.payload.recommendationReason,
    });
    expect(d?.choices.map((c) => c.id)).toEqual(['resolved', 'retry']);
    expect(d?.recommended).toMatchObject({ choiceId: 'retry', by: 'asker' });
  });

  it('repoConflictChoices is the card variant without "Cancel the card"', () => {
    const s = repoConflictChoices();
    expect(s.options.map((o) => o.id)).not.toContain('cancel_card');
    expect(s.options.map((o) => o.id)).toContain(s.recommendation);
  });
});
