import { describe, expect, it } from 'vitest';
import {
  actingRoleFor,
  BUILT_WITH_OPTIONS,
  CREW_PRESETS,
  claimChain,
  crewCoverage,
  crewCoverageLine,
  getBuiltinWorkflow,
  staffedCardView,
  switchCombinations,
  whoTakes,
  workflowForPlan,
  workflowSwitches,
} from '../src/index.ts';
import type { WorkflowDefinition } from '../src/workflows/schema.ts';

const crewRoles = (id: string) =>
  new Set(CREW_PRESETS.find((c) => c.id === id)!.slots.map((s) => s.roleKey as string));

/** Every workflow a new project can get: the one of each Built with option, deduplicated. */
const planWorkflows = (): WorkflowDefinition[] => {
  const out = new Map<string, WorkflowDefinition>();
  for (const o of BUILT_WITH_OPTIONS) {
    const def = workflowForPlan(o.id);
    if (def) out.set(`${def.key}@${def.version}`, def);
  }
  return [...out.values()];
};

describe('every crew carries a card from Spec to Done', () => {
  it('covers code, research, feed and office work', () => {
    expect(planWorkflows().map((d) => d.key)).toEqual(
      expect.arrayContaining(['code', 'research', 'feed', 'business-enquiry']),
    );
  });

  it('every crew x workflow x switches has a taker for every step, never the builder at a guarded step', () => {
    const problems: string[] = [];
    for (const crew of CREW_PRESETS) {
      const hired = crewRoles(crew.id);
      for (const def of planWorkflows()) {
        for (const gap of crewCoverage(def, hired).gaps) {
          problems.push(
            `crew=${crew.id} workflow=${def.key}@${def.version} switches=${JSON.stringify(gap.switches)} step=${gap.stageId}: ${gap.problem}`,
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('reports a step nobody can take, naming it', () => {
    const def = getBuiltinWorkflow('code')!;
    const gaps = crewCoverage(def, new Set(['ba', 'builder'])).gaps;
    expect(gaps.some((g) => g.stageId === 'review' && g.problem === 'nobody')).toBe(true);
  });
});

describe('claim chain', () => {
  const code = getBuiltinWorkflow('code')!;
  const stage = (id: string) => code.stages.find((s) => s.id === id)!;
  const solo = crewRoles('solo');
  const product = crewRoles('product');
  const full = crewRoles('full');

  it('Solo: the BA plans, the reviewer tests as the tester, the builder writes docs', () => {
    expect(whoTakes(stage('planning'), solo, true)).toEqual({
      role: 'ba',
      via: 'stand_in',
      actsAs: 'planner',
    });
    expect(whoTakes(stage('test'), solo, true)).toEqual({
      role: 'reviewer',
      via: 'stand_in',
      actsAs: 'tester',
    });
    expect(whoTakes(stage('docs'), solo, true)).toEqual({
      role: 'builder',
      via: 'stand_in',
      actsAs: 'writer',
    });
    expect(whoTakes(stage('pre_review'), solo, true)).toEqual({
      role: 'reviewer',
      via: 'fallback',
      actsAs: null,
    });
    expect(whoTakes(stage('qa_steps'), solo, true)).toEqual({ role: 'ba', via: 'fallback', actsAs: null });
  });

  it('Product: the builder writes docs', () => {
    expect(whoTakes(stage('docs'), product, true)?.role).toBe('builder');
  });

  it('Full: every step goes to its own role or declared fallback, as before', () => {
    for (const s of code.stages.filter((x) => x.kind === 'agent')) {
      const t = whoTakes(s, full, true)!;
      expect(t.via).not.toBe('stand_in');
      expect(t.actsAs).toBeNull();
    }
  });

  it('a hired role takes over from the stand-in with nothing stored', () => {
    const later = new Set([...solo, 'tester']);
    expect(whoTakes(stage('test'), later, true)).toEqual({ role: 'tester', via: 'own', actsAs: null });
  });

  it('custom workflows keep only their declared fallback', () => {
    expect(claimChain({ claimRole: 'tester', fallbackRole: undefined }, false)).toEqual([
      { role: 'tester', via: 'own', actsAs: null },
    ]);
    expect(whoTakes({ claimRole: 'tester' }, solo, false)).toBeNull();
  });

  it('no stand-in ever makes the builder a reviewer or tester', () => {
    for (const role of ['reviewer', 'pre_reviewer', 'tester', 'checker']) {
      expect(claimChain({ claimRole: role }, true).map((t) => t.role)).not.toContain('builder');
    }
  });
});

describe('design is skipped without an architect', () => {
  it('forces designNeeded false, except for investigation-only cards', () => {
    expect(staffedCardView({ designNeeded: true }, new Set(['ba']))).toEqual({
      designNeeded: false,
      designReview: false,
    });
    expect(staffedCardView({ designNeeded: true, investigationOnly: true }, new Set(['ba']))).toEqual({
      designNeeded: true,
      investigationOnly: true,
    });
    expect(staffedCardView({ designNeeded: true }, new Set(['architect']))).toEqual({ designNeeded: true });
  });

  it('Solo on code runs no investigate step', () => {
    const cov = crewCoverage(getBuiltinWorkflow('code')!, crewRoles('solo'));
    expect(cov.skipped.map((s) => s.stageId)).toContain('investigate');
  });
});

describe('switch combinations', () => {
  it('lists every combination', () => {
    expect(switchCombinations(['a', 'b'])).toHaveLength(4);
    expect(workflowSwitches(getBuiltinWorkflow('code')!)).toEqual(
      expect.arrayContaining(['designNeeded', 'docsNeeded']),
    );
  });
});

describe('plan line', () => {
  const line = (crew: string, builtWith: string | null) =>
    crewCoverageLine(CREW_PRESETS.find((c) => c.id === crew)!, workflowForPlan(builtWith)!);

  it('Solo on code', () => {
    expect(line('solo', null)).toBe(
      'Solo builder: no architect, tester or writer, so no design step; the BA plans, the reviewer also tests and the builder writes the docs.',
    );
  });
  it('Product on code', () => {
    expect(line('product', null)).toBe('Product crew: no writer, so the builder writes the docs.');
  });
  it('Full on code: none', () => {
    expect(line('full', null)).toBeNull();
  });
  it('Solo on research', () => {
    expect(line('solo', 'no-code-research')).toBe(
      'Solo builder: no researcher or fact checker, so the BA researches and the reviewer checks the facts.',
    );
  });
});

describe('acting role', () => {
  it('a stand-in works as the stage role; own role and declared fallback keep their own', () => {
    expect(actingRoleFor({ claimRole: 'tester' }, 'reviewer')).toBe('tester');
    expect(actingRoleFor({ claimRole: 'planner', fallbackRole: 'architect' }, 'ba')).toBe('planner');
    expect(actingRoleFor({ claimRole: 'planner', fallbackRole: 'architect' }, 'architect')).toBeNull();
    expect(actingRoleFor({ claimRole: 'tester' }, 'tester')).toBeNull();
    expect(actingRoleFor({ claimRole: 'writer' }, 'builder')).toBe('writer');
  });

  it('a tests-only build has no acting role', () => {
    expect(actingRoleFor({ claimRole: 'builder' }, 'tester', true)).toBeNull();
  });
});
