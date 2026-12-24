import { describe, expect, it } from 'vitest';
import {
  CeoLimitsSchema,
  CeoRpcSchema,
  DEFAULT_CEO_LIMITS,
  type DelegationFacts,
  endOfEvent,
  isRepairAction,
  ownerMatterProblem,
  REPAIR_ACTIONS,
  reroutesLeft,
  resultLine,
  routeLine,
  suggestRoutes,
} from '../src/index.ts';

const facts = (over: Partial<DelegationFacts> = {}): DelegationFacts => ({
  devopsReachable: true,
  consultAvailable: true,
  inWake: false,
  tried: [],
  ...over,
});

describe('suggestRoutes (advisory)', () => {
  it('an environment problem goes to DevOps first', () => {
    const r = suggestRoutes('the test site is slow, sort it out', facts());
    expect(r[0]?.route).toBe('devops');
    expect(r.map((x) => x.route)).not.toContain('repair');
  });

  it('a design question goes to an architect consultation, then a card', () => {
    const r = suggestRoutes('what would changing the brief builder affect?', facts());
    expect(r[0]).toMatchObject({ route: 'consult', who: 'an architect' });
    expect(r.map((x) => x.route)).toContain('card');
  });

  it('a new feature goes on the board through the BA', () => {
    expect(suggestRoutes('add CSV export to reports in P5', facts())[0]?.route).toBe('card');
  });

  it('a question about the organisation is answered by Ada herself', () => {
    expect(suggestRoutes('how many cards are blocked?', facts())[0]?.route).toBe('self');
  });

  it('a failed DevOps attempt moves DevOps last and offers a repair', () => {
    const r = suggestRoutes(
      'the test site is slow',
      facts({ tried: [{ route: 'devops', status: 'failed' }] }),
    );
    expect(r.at(-1)?.route).toBe('devops');
    expect(r.map((x) => x.route)).toContain('repair');
  });

  it('with no DevOps reachable a repair is offered and DevOps is not', () => {
    const r = suggestRoutes('the server is down', facts({ devopsReachable: false }));
    expect(r.map((x) => x.route)).not.toContain('devops');
    expect(r.map((x) => x.route)).toContain('repair');
  });

  it('inside a wake, self comes after the routes that act', () => {
    const r = suggestRoutes('who is stuck on the board?', facts({ inWake: true }));
    expect(r[0]?.route).not.toBe('self');
  });
});

describe('ownerMatterProblem', () => {
  const policy = { delegated: ['manual_qa' as const] };
  it('an undelegated reserved key is the owner’s', () => {
    expect(ownerMatterProblem({ kind: 'approval', key: 'production_deploy' }, policy)).toBeNull();
  });
  it('a reserved key delegated to Ada is hers', () => {
    expect(ownerMatterProblem({ kind: 'approval', key: 'manual_qa' }, policy)).toMatch(/delegated/);
  });
  it('a product decision is the owner’s', () => {
    expect(ownerMatterProblem({ kind: 'product' }, policy)).toBeNull();
  });
  it('a never-delegable class is the owner’s', () => {
    expect(ownerMatterProblem({ kind: 'budget', key: 'budget.raise' }, policy)).toBeNull();
  });
  it('an unknown matter or a key that is not reserved is refused', () => {
    expect(ownerMatterProblem({ kind: 'whatever' }, policy)).toMatch(/--matter/);
    expect(ownerMatterProblem(undefined, policy)).toMatch(/--matter/);
    expect(ownerMatterProblem({ kind: 'approval', key: 'card.priority' }, policy)).toMatch(/not reserved/);
    expect(ownerMatterProblem({ kind: 'rights' }, policy)).toMatch(/--key/);
  });
});

describe('reroutesLeft', () => {
  it('counts attempts after the first, not owner questions', () => {
    expect(reroutesLeft([], 2)).toBe(3);
    expect(reroutesLeft([{ route: 'devops' }], 2)).toBe(2);
    expect(reroutesLeft([{ route: 'devops' }, { route: 'consult' }], 2)).toBe(1);
    expect(reroutesLeft([{ route: 'devops' }, { route: 'consult' }, { route: 'card' }], 2)).toBe(0);
    expect(reroutesLeft([{ route: 'devops' }, { route: 'owner' }, { route: 'consult' }], 2)).toBe(1);
  });
  it('limit 0 allows the first route only', () => {
    expect(reroutesLeft([{ route: 'devops' }], 0)).toBe(0);
  });
});

describe('routeLine and resultLine', () => {
  it('a route line names who and why on one line', () => {
    const l = routeLine({
      route: 'devops',
      who: 'DevOps on devbox',
      why: 'the test site is an environment matter',
      attempt: 1,
    });
    expect(l).toBe('→ DevOps on devbox: the test site is an environment matter');
  });
  it('a re-route line says what ended and the attempt', () => {
    const l = routeLine({
      route: 'consult',
      who: 'architect Mary (advice)',
      why: 'the slowness may be in the code',
      attempt: 2,
      maxAttempts: 3,
      previous: { route: 'devops', who: 'DevOps', status: 'failed' },
    });
    expect(l).toMatch(/^↻ DevOps ended \(failed\)\. Next: architect Mary/);
    expect(l).toMatch(/Attempt 2 of 3\.$/);
  });
  it('an owner line says it needs the owner', () => {
    expect(
      routeLine({ route: 'owner', who: 'budget', why: 'a bigger server costs money', attempt: 1 }),
    ).toMatch(/^\? This needs you \(budget\)/);
  });
  it('lines are at most 200 characters with no newline, also for a long why', () => {
    const why = `${'very long reason\n'.repeat(40)}`;
    for (const l of [
      routeLine({ route: 'devops', who: 'DevOps', why, attempt: 1 }),
      routeLine({
        route: 'card',
        who: 'the BA',
        why,
        attempt: 3,
        maxAttempts: 3,
        previous: { route: 'devops', status: 'timed_out' },
      }),
      resultLine({ route: 'consult', who: `x${'y'.repeat(300)}`, status: 'no_answer', cause: 'time_limit' }),
    ]) {
      expect(l.length).toBeLessThanOrEqual(200);
      expect(l).not.toContain('\n');
    }
    expect(
      routeLine({
        route: 'card',
        who: 'the BA',
        why,
        attempt: 3,
        maxAttempts: 3,
        previous: { route: 'devops', status: 'failed' },
      }),
    ).toMatch(/Attempt 3 of 3\.$/);
  });
  it('a result line uses server words and the cause', () => {
    expect(
      resultLine({ route: 'consult', who: 'architect Mary', status: 'no_answer', cause: 'time_limit' }),
    ).toBe('✗ architect Mary: no answer (time limit).');
    expect(resultLine({ route: 'devops', who: 'DevOps', status: 'done', cause: 'event' })).toBe(
      '✓ DevOps: done.',
    );
  });
});

describe('endOfEvent', () => {
  it.each([
    ['DevOpsRequestCompleted', { status: 'done' }, 'done'],
    ['DevOpsRequestCompleted', { status: 'failed' }, 'failed'],
    ['DevOpsRequestCancelled', {}, 'failed'],
    ['ConsultationEnded', { outcome: 'answer', reason: 'answered' }, 'done'],
    ['ConsultationEnded', { outcome: 'decision', reason: 'answered' }, 'done'],
    ['ConsultationEnded', { outcome: 'no_answer', reason: 'time_limit' }, 'no_answer'],
    ['ConsultationEnded', { outcome: 'no_answer', reason: 'round_limit' }, 'no_answer'],
    ['ConsultationEnded', { outcome: 'no_answer', reason: 'asker_ended' }, 'cancelled'],
    ['CardFinalized', {}, 'done'],
    ['CardCancelled', { cause: 'project_archived' }, 'failed'],
  ])('%s %j -> %s', (type, payload, status) => {
    expect(endOfEvent(type, payload)?.status).toBe(status);
  });
  it('keeps the consultation reason as the cause', () => {
    expect(endOfEvent('ConsultationEnded', { outcome: 'no_answer', reason: 'round_limit' })?.cause).toBe(
      'round_limit',
    );
  });
  it('a split card does not end the route; other events do not either', () => {
    expect(endOfEvent('CardCancelled', { cause: 'split' })).toBeNull();
    expect(endOfEvent('CardMoved', {})).toBeNull();
  });
});

describe('repair actions and the re-route limit', () => {
  it('repairs never include hires, models, policy, orders or deploys', () => {
    for (const a of ['hire', 'model', 'deploy', 'invoke-order', 'devops', 'approve-devops', 'cancel-card'])
      expect(isRepairAction(a)).toBe(false);
    expect(REPAIR_ACTIONS).toContain('release');
  });
  it('maxReroutesPerTask defaults to 2, ranges 0..5, and stored policies without it parse', () => {
    expect(DEFAULT_CEO_LIMITS.maxReroutesPerTask).toBe(2);
    expect(CeoLimitsSchema.parse({ maxActionsPerHour: 10 }).maxReroutesPerTask).toBe(2);
    expect(CeoLimitsSchema.safeParse({ maxReroutesPerTask: 0 }).success).toBe(true);
    expect(CeoLimitsSchema.safeParse({ maxReroutesPerTask: 6 }).success).toBe(false);
  });
  it('the delegate op parses and needs a why', () => {
    const ok = CeoRpcSchema.safeParse({
      op: 'delegate',
      title: 'Test site is slow',
      route: 'devops',
      why: 'environment matter',
      reason: 'the owner asked',
      confidence: 0.8,
    });
    expect(ok.success).toBe(true);
    expect(
      CeoRpcSchema.safeParse({ op: 'delegate', route: 'devops', reason: 'x y z', confidence: 1 }).success,
    ).toBe(false);
  });
});
