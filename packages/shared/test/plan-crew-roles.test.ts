import { describe, expect, it } from 'vitest';
import {
  type AdaPlanProposal,
  completePlan,
  crewMinimum,
  type PlanFacts,
  ProjectPlanSchema,
  planCrewRoles,
  planFromStarter,
  sizePlanCrew,
  workflowForPlan,
} from '../src/index.ts';

const WS = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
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

const complete = (a: AdaPlanProposal) => {
  const r = completePlan(a, facts);
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
};
const count = (p: { crew: { roles?: { roleKey: string; count: number }[] } }, k: string) =>
  p.crew.roles?.find((r) => r.roleKey === k)?.count ?? 0;
const min = crewMinimum({ workflow: workflowForPlan('nextjs')!, docs: false });

describe('completePlan sizes the crew', () => {
  it('without roles gives the proposal for the workflow (planner, pre-reviewer, reviewer, tester)', () => {
    const p = complete(booking);
    for (const m of min) expect(count(p, m.roleKey)).toBeGreaterThanOrEqual(1);
    expect(count(p, 'writer')).toBe(0);
    expect(p.crew.docs).toBe(false);
    expect(p.crew.roles!.every((r) => r.reason.length > 0)).toBe(true);
  });

  it('raises Ada roles below the minimum back to it and keeps her higher counts', () => {
    const p = complete({
      ...booking,
      crew: {
        ...booking.crew,
        roles: [
          { roleKey: 'tester', count: 0, reason: 'No tests.' },
          { roleKey: 'reviewer', count: 3, reason: 'Payments need care.' },
        ],
      },
    });
    expect(count(p, 'tester')).toBe(1);
    expect(count(p, 'reviewer')).toBe(3);
  });

  it('gives two builders for two first cards', () => {
    const p = complete({
      ...booking,
      firstCards: [
        { title: 'A', description: '' },
        { title: 'B', description: '' },
      ],
    });
    expect(count(p, 'builder')).toBe(2);
  });

  it('adds a writer when docs are on', () => {
    expect(count(complete({ ...booking, crew: { ...booking.crew, docs: true } }), 'writer')).toBe(1);
  });
});

describe('sizePlanCrew (a preset-only plan from an older runner)', () => {
  it('sizes a plan without roles and keeps a plan with roles as it is', () => {
    const p = complete(booking);
    const old = { ...p, crew: { preset: p.crew.preset, reason: p.crew.reason } };
    const sized = sizePlanCrew(old);
    for (const m of min) expect(count(sized, m.roleKey)).toBeGreaterThanOrEqual(1);
    const owner = { ...p, crew: { ...p.crew, roles: [{ roleKey: 'builder', count: 1, reason: 'Mine.' }] } };
    expect(sizePlanCrew(owner)).toBe(owner);
  });

  it('raises Ada roles from a runner result back to the minimum', () => {
    const p = complete(booking);
    const low = { ...p, crew: { ...p.crew, roles: [{ roleKey: 'reviewer', count: 2, reason: 'Two.' }] } };
    const sized = sizePlanCrew(low, { ada: true });
    for (const m of min) expect(count(sized, m.roleKey)).toBeGreaterThanOrEqual(1);
    expect(count(sized, 'reviewer')).toBe(2);
  });
});

describe('plan rules for the roles', () => {
  it('allows the owner to go below the minimum', () => {
    const p = complete(booking);
    const lower = { ...p, crew: { ...p.crew, roles: p.crew.roles!.map((r) => ({ ...r, count: 0 })) } };
    expect(ProjectPlanSchema.safeParse(lower).success).toBe(true);
  });

  it('refuses an unknown role, DevOps, a repeated role and a count above 5', () => {
    const p = complete(booking);
    const withRoles = (roles: unknown) =>
      ProjectPlanSchema.safeParse({ ...p, crew: { ...p.crew, roles } }).success;
    expect(withRoles([{ roleKey: 'wizard', count: 1, reason: 'x' }])).toBe(false);
    expect(withRoles([{ roleKey: 'devops', count: 1, reason: 'x' }])).toBe(false);
    expect(
      withRoles([
        { roleKey: 'builder', count: 1, reason: 'x' },
        { roleKey: 'builder', count: 1, reason: 'y' },
      ]),
    ).toBe(false);
    expect(withRoles([{ roleKey: 'builder', count: 6, reason: 'x' }])).toBe(false);
  });

  it('planCrewRoles falls back to the preset counts for an old plan', () => {
    const p = complete(booking);
    expect(
      planCrewRoles({ crew: { preset: 'full', reason: 'x' } }).find((r) => r.roleKey === 'builder')!.count,
    ).toBe(2);
    expect(planCrewRoles(p)).toBe(p.crew.roles);
  });
});

describe('planFromStarter', () => {
  it('proposes the crew for the code workflow', () => {
    const r = planFromStarter({ starterId: 'nextjs', workstationId: WS, takenKeys: [], repoOwner: null });
    if (!r.ok) throw new Error(r.reason);
    for (const m of min) expect(count(r.plan, m.roleKey)).toBe(1);
  });
});
