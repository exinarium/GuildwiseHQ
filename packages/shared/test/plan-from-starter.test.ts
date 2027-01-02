import { describe, expect, it } from 'vitest';
import {
  isDirectPlanSource,
  PLAN_UNKNOWN_STARTER,
  PlanSourceSchema,
  ProjectPlanSchema,
  planFromStarter,
  STARTER_IDS,
  toolsForBuiltWith,
} from '../src/index.ts';

const WS = '0192f3a0-0000-7000-8000-000000000010';
const make = (starterId: string, takenKeys: string[] = []) =>
  planFromStarter({ starterId, workstationId: WS, takenKeys, repoOwner: null });

describe('planFromStarter', () => {
  it.each([...STARTER_IDS])('builds a valid plan from the %s starter', (id) => {
    const r = make(id);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(ProjectPlanSchema.safeParse(r.plan).success).toBe(true);
    expect(r.plan.builtWith.chosen).toBe(id);
    expect(r.plan.builtWith.pick?.id).toBe(id);
    expect(r.plan.tools.map((t) => t.id)).toEqual(toolsForBuiltWith(id).map((t) => t.id));
    expect(r.plan.crew.preset).toBe('product');
    expect(r.plan.repository.kind).toBe('new');
    expect(r.plan.runsOn.workstationId).toBe(WS);
    expect(r.plan.builtWith.alternatives).toHaveLength(2);
    expect(r.plan.builtWith.alternatives.every((a) => a.id !== id)).toBe(true);
  });

  it('takes the next free key when the first is taken', () => {
    const first = make('nextjs');
    if (!first.ok) throw new Error('expected a plan');
    const second = make('nextjs', [first.plan.key]);
    expect(second.ok && second.plan.key).not.toBe(first.plan.key);
    expect(second.ok).toBe(true);
  });

  it('refuses an id that is not in the catalogue', () => {
    expect(make('cobol')).toEqual({ ok: false, reason: PLAN_UNKNOWN_STARTER });
  });
});

describe('PlanSourceSchema starter and repository', () => {
  const uuid = '0192f3a0-0000-7000-8000-000000000011';
  it('accepts a catalogue starter and a repository reference', () => {
    expect(PlanSourceSchema.safeParse({ kind: 'starter', starterId: 'nextjs' }).success).toBe(true);
    expect(PlanSourceSchema.safeParse({ kind: 'repository', inspectionId: uuid }).success).toBe(true);
  });
  it('rejects an unknown starter with the catalogue message', () => {
    const r = PlanSourceSchema.safeParse({ kind: 'starter', starterId: 'cobol' });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.issues[0]?.message).toBe(PLAN_UNKNOWN_STARTER);
      expect(r.error.issues[0]?.path).toEqual(['starterId']);
    }
  });
  it('rejects an empty id, an extra field and a bad repository reference', () => {
    expect(PlanSourceSchema.safeParse({ kind: 'starter', starterId: '' }).success).toBe(false);
    expect(PlanSourceSchema.safeParse({ kind: 'starter', starterId: 'nextjs', x: 1 }).success).toBe(false);
    expect(PlanSourceSchema.safeParse({ kind: 'repository', inspectionId: 'nope' }).success).toBe(false);
    expect(PlanSourceSchema.safeParse({ kind: 'repository', inspectionId: '' }).success).toBe(false);
  });
  it('knows which sources are built by code', () => {
    expect(isDirectPlanSource({ kind: 'starter', starterId: 'nextjs' })).toBe(true);
    expect(isDirectPlanSource({ kind: 'repository', inspectionId: uuid })).toBe(true);
    expect(isDirectPlanSource({ kind: 'sentence', text: 'A booking site' })).toBe(false);
  });
});
