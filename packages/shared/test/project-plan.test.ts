import { describe, expect, it } from 'vitest';
import {
  AdaPlanAnswerSchema,
  type AdaPlanProposal,
  BUILT_WITH_OPTIONS,
  completePlan,
  EditPlanRequestSchema,
  freeKey,
  keyFromName,
  type PlanFacts,
  PlanQuestionSchema,
  PlanSourceSchema,
  ProjectPlanRunResultSchema,
  ProjectPlanSchema,
  repoSlug,
  toolsForBuiltWith,
  withBuiltWith,
} from '../src/index.ts';

const WS = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
const REQ = '5b1c3a77-0d0e-4c41-9e83-6b3f0f2a1c22';
const facts: PlanFacts = {
  workstationId: WS,
  computerName: 'Studio',
  repoOwner: 'acme',
  takenKeys: [],
  seats: 3,
};

const booking: AdaPlanProposal = {
  kind: 'plan',
  name: 'Salon bookings',
  key: 'BOOK',
  builtWith: {
    pick: { id: 'nextjs', reason: 'Pages, sign-in and payments in one app.' },
    alternatives: [
      { id: 'astro', reason: 'If it is mostly pages.' },
      { id: 'django', reason: 'If you prefer Python.' },
    ],
  },
  repository: 'new',
  crew: { preset: 'product', reason: 'People will pay for it.' },
  firstCards: [{ title: 'Booking page', description: 'Pick a service and a time.' }],
};

function plan() {
  const r = completePlan(booking, facts);
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
}

describe('ProjectPlanSchema', () => {
  it('accepts a complete plan made from an answer', () => {
    const p = plan();
    expect(p.key).toBe('BOOK');
    expect(p.builtWith.chosen).toBe('nextjs');
    expect(p.repository).toEqual({ kind: 'new', owner: 'acme', name: 'salon-bookings' });
    expect(p.tools.map((t) => t.id)).toEqual(toolsForBuiltWith('nextjs').map((t) => t.id));
    expect(p.runsOn.workstationId).toBe(WS);
    expect(ProjectPlanSchema.safeParse(p).success).toBe(true);
  });

  it('rejects a missing field', () => {
    const { crew: _c, ...rest } = plan();
    expect(ProjectPlanSchema.safeParse(rest).success).toBe(false);
  });

  it('rejects one or three alternatives', () => {
    const p = plan();
    const one = { ...p, builtWith: { ...p.builtWith, alternatives: [p.builtWith.alternatives[0]] } };
    const three = {
      ...p,
      builtWith: {
        ...p.builtWith,
        alternatives: [...p.builtWith.alternatives, { id: 'rails', reason: 'x' }],
      },
    };
    expect(ProjectPlanSchema.safeParse(one).success).toBe(false);
    expect(ProjectPlanSchema.safeParse(three).success).toBe(false);
  });

  it('rejects a repeated alternative and an unknown stack', () => {
    const p = plan();
    const repeated = {
      ...p,
      builtWith: { ...p.builtWith, alternatives: [p.builtWith.alternatives[0], p.builtWith.alternatives[0]] },
    };
    const unknown = { ...p, builtWith: { ...p.builtWith, pick: { id: 'cobol-web', reason: 'x' } } };
    expect(ProjectPlanSchema.safeParse(repeated).success).toBe(false);
    expect(ProjectPlanSchema.safeParse(unknown).success).toBe(false);
  });

  it('rejects a malformed key and an empty name with the dialog words', () => {
    const p = plan();
    const bad = ProjectPlanSchema.safeParse({ ...p, key: 'b-1' });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.message).toBe('Key is 2-10 characters: A-Z and 0-9, starting with a letter');
    const empty = ProjectPlanSchema.safeParse({ ...p, name: '  ' });
    expect(empty.error?.issues[0]?.message).toBe('Name is required');
  });

  it('rejects tools that do not match the stack', () => {
    const p = plan();
    expect(ProjectPlanSchema.safeParse({ ...p, tools: [] }).success).toBe(false);
    expect(ProjectPlanSchema.safeParse({ ...p, tools: [{ id: 'python', install: true }] }).success).toBe(
      false,
    );
  });

  it('rejects an extra field such as a token', () => {
    expect(ProjectPlanSchema.safeParse({ ...plan(), token: 'abc' }).success).toBe(false);
    const p = plan();
    expect(
      ProjectPlanSchema.safeParse({ ...p, repository: { ...p.repository, password: 'x' } }).success,
    ).toBe(false);
  });

  it('rejects text that looks like a secret', () => {
    const p = plan();
    const card = { title: 'Set up', description: 'use ghp_abcdefghijklmnopqrstuvwxyz0123456789AB' };
    expect(ProjectPlanSchema.safeParse({ ...p, firstCards: [card] }).success).toBe(false);
  });

  it('rejects a no-code stack with a repository, and a code stack without one', () => {
    const p = plan();
    expect(ProjectPlanSchema.safeParse({ ...p, repository: { kind: 'none' } }).success).toBe(false);
    const nc = withBuiltWith(p, 'no-code-research');
    expect(nc.repository).toEqual({ kind: 'none' });
    expect(nc.tools).toEqual([]);
    expect(ProjectPlanSchema.safeParse(nc).success).toBe(true);
    expect(ProjectPlanSchema.safeParse({ ...nc, repository: p.repository }).success).toBe(false);
  });

  it('rejects an existing repository address with a sign-in in it', () => {
    const p = plan();
    const withUser = {
      ...p,
      repository: { kind: 'existing', remote: 'https://me:pw@github.com/acme/site.git', name: 'acme/site' },
    };
    expect(ProjectPlanSchema.safeParse(withUser).success).toBe(false);
  });

  it('withBuiltWith keeps tools consistent and brings a repository back', () => {
    const p = withBuiltWith(withBuiltWith(plan(), 'no-code-feed'), 'django', { repoOwner: 'acme' });
    expect(p.repository).toEqual({ kind: 'new', owner: 'acme', name: 'salon-bookings' });
    expect(ProjectPlanSchema.safeParse(p).success).toBe(true);
  });

  it('edits are checked with the same schema', () => {
    expect(EditPlanRequestSchema.safeParse({ version: 1, plan: plan() }).success).toBe(true);
    expect(EditPlanRequestSchema.safeParse({ version: 1, plan: { ...plan(), key: '1AB' } }).success).toBe(
      false,
    );
  });
});

describe('the question', () => {
  it('must start with "I need to know"', () => {
    expect(PlanQuestionSchema.safeParse('I need to know who will use it.').success).toBe(true);
    expect(PlanQuestionSchema.safeParse('Who will use it?').success).toBe(false);
    expect(PlanQuestionSchema.safeParse('I need to know').success).toBe(false);
    expect(AdaPlanAnswerSchema.safeParse({ kind: 'question', question: 'What is it?' }).success).toBe(false);
    expect(
      ProjectPlanRunResultSchema.safeParse({
        outcome: 'question',
        requestId: REQ,
        question: 'I need to know more.',
      }).success,
    ).toBe(true);
  });
});

describe('completePlan', () => {
  it('takes the first free key variant when the key is taken', () => {
    const r = completePlan(booking, { ...facts, takenKeys: ['BOOK', 'BOOK2'] });
    expect(r.ok && r.plan.key).toBe('BOOK3');
  });

  it('fills a no-code stack with no repository and no tools', () => {
    const r = completePlan(
      {
        ...booking,
        builtWith: {
          pick: { id: 'no-code-research', reason: 'Research.' },
          alternatives: [
            { id: 'no-code-feed', reason: 'A digest.' },
            { id: 'astro', reason: 'A site.' },
          ],
        },
      },
      facts,
    );
    expect(r.ok && r.plan.repository).toEqual({ kind: 'none' });
    expect(r.ok && r.plan.tools).toEqual([]);
  });

  it('refuses an unknown crew, an unknown stack and an invalid key', () => {
    expect(completePlan({ ...booking, crew: { preset: 'army', reason: 'x' } }, facts).ok).toBe(false);
    expect(
      completePlan(
        { ...booking, builtWith: { ...booking.builtWith, pick: { id: 'cobol', reason: 'x' } } },
        facts,
      ).ok,
    ).toBe(false);
    expect(completePlan({ ...booking, key: '9' }, facts).ok).toBe(false);
  });
});

describe('helpers', () => {
  it('slugs, keys and free keys', () => {
    expect(repoSlug('Salon Bookings!')).toBe('salon-bookings');
    expect(repoSlug('!!!')).toBe('project');
    expect(keyFromName('2go Salon')).toBe('GOSALON');
    expect(freeKey('AB', ['AB'])).toBe('AB2');
    expect(freeKey('ab', [])).toBeNull();
  });

  it('every Built with option has a unique id', () => {
    const ids = BUILT_WITH_OPTIONS.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('the source accepts a sentence, a starting point and a repository', () => {
    expect(PlanSourceSchema.safeParse({ kind: 'sentence', text: 'A booking site' }).success).toBe(true);
    expect(PlanSourceSchema.safeParse({ kind: 'starting_point', point: 'phone_app' }).success).toBe(true);
    expect(PlanSourceSchema.safeParse({ kind: 'starting_point', point: 'game' }).success).toBe(false);
  });
});
