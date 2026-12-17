import { existsSync } from 'node:fs';
import { type ProjectPlanPayload, ProjectPlanRunResultSchema, ProjectPlanSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { MockAdapter } from '../src/adapters/mock.ts';
import type { RuntimeAdapter } from '../src/adapters/types.ts';
import { MockRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { renderPlanPrompt } from '../src/plan/instructions.ts';
import { MOCK_PLAN_QUESTION } from '../src/plan/mock-plans.ts';
import { PlanRuns, parsePlanAnswer, planResultFromText, runPlan } from '../src/plan/plan.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const WS = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
let n = 0;
function payload(over: Partial<ProjectPlanPayload> = {}): ProjectPlanPayload {
  n += 1;
  return {
    requestId: `5b1c3a77-0d0e-4c41-9e83-6b3f0f2a1c${String(n).padStart(2, '0')}`,
    draftId: '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0',
    attempt: 1,
    ada: { agentId: '11111111-2222-4333-8444-555555555555', name: 'Ada', runtime: 'mock', model: 'mock' },
    source: { kind: 'sentence', text: 'A booking site for my hair salon' },
    exchanges: [],
    facts: { workstationId: WS, computerName: 'Studio', repoOwner: 'acme', takenKeys: [], seats: 3 },
    ...over,
  };
}

function setup() {
  const paths = runnerPaths(tmp());
  const adapters = new Map<string, RuntimeAdapter>([
    ['mock', new MockAdapter(MockRuntimeConfigSchema.parse({ enabled: true }), paths)],
  ]);
  return { paths, adapters };
}

describe('project.plan with the mock runtime', () => {
  it.each([
    ['A booking site for my hair salon', 'nextjs', 'product'],
    ['A phone app to track my daily habits', 'expo', 'product'],
    ['A weekly research digest of new climate papers', 'no-code-research', 'solo'],
  ])('"%s" gives a whole, valid plan', async (text, stack, crew) => {
    const deps = setup();
    const r = await runPlan(deps, payload({ source: { kind: 'sentence', text } }));
    expect(ProjectPlanRunResultSchema.safeParse(r).success).toBe(true);
    if (r.outcome !== 'plan') throw new Error(JSON.stringify(r));
    expect(ProjectPlanSchema.safeParse(r.plan).success).toBe(true);
    expect(r.plan.builtWith.pick?.id).toBe(stack);
    expect(r.plan.builtWith.alternatives).toHaveLength(2);
    expect(r.plan.crew.preset).toBe(crew);
    expect(r.plan.firstCards.length).toBeGreaterThan(0);
    expect(r.plan.runsOn.workstationId).toBe(WS);
    expect(r.plan.name.length).toBeGreaterThan(0);
  });

  it('a starting point gives a valid plan', async () => {
    const r = await runPlan(setup(), payload({ source: { kind: 'starting_point', point: 'website' } }));
    expect(r.outcome).toBe('plan');
  });

  it('a vague sentence gives the "I need to know" question, and an answer gives a plan', async () => {
    const deps = setup();
    const q = await runPlan(deps, payload({ source: { kind: 'sentence', text: 'something cool' } }));
    expect(q).toMatchObject({ outcome: 'question', question: MOCK_PLAN_QUESTION });
    const r = await runPlan(
      deps,
      payload({
        source: { kind: 'sentence', text: 'something cool' },
        exchanges: [{ question: MOCK_PLAN_QUESTION, answer: 'Salon customers booking appointments' }],
      }),
    );
    expect(r.outcome).toBe('plan');
    if (r.outcome === 'plan') expect(r.plan.builtWith.pick?.id).toBe('nextjs');
  });

  it('an answer that is not a plan is a failure, never part of a plan', async () => {
    const r = await runPlan(
      setup(),
      payload({ source: { kind: 'sentence', text: 'A booking site [mock:bad-plan]' } }),
    );
    expect(r).toMatchObject({ outcome: 'failed', code: 'bad_output' });
    expect('plan' in r).toBe(false);
  });

  it('a taken key gets the next free one', async () => {
    const p = payload();
    const r = await runPlan(setup(), { ...p, facts: { ...p.facts, takenKeys: ['BOOK'] } });
    expect(r.outcome === 'plan' && r.plan.key).toBe('BOOK2');
  });

  it('an unknown runtime and a signed-out account fail cleanly', async () => {
    const deps = setup();
    const p = payload();
    expect(await runPlan(deps, { ...p, ada: { ...p.ada, runtime: 'nope' } })).toMatchObject({
      outcome: 'failed',
      code: 'runtime_unavailable',
    });
    const mock = deps.adapters.get('mock') as MockAdapter & { accountGate?: unknown };
    mock.accountGate = () => ({ state: 'login', login: 'expired' });
    expect(await runPlan(deps, payload())).toMatchObject({ outcome: 'failed', code: 'signed_out' });
  });

  it('times out and can be cancelled; the run folder is removed', async () => {
    process.env.AOM_MOCK_STEP_MS = '200';
    try {
      const deps = setup();
      const slow = payload({ source: { kind: 'sentence', text: 'A booking site [mock:slow]' } });
      const t = await runPlan({ ...deps, timeoutMs: 100 }, slow);
      expect(t).toMatchObject({ outcome: 'failed', code: 'timeout' });
      expect(existsSync(deps.paths.agentDir(`project-plan-${slow.requestId}`))).toBe(false);

      const runs = new PlanRuns(deps);
      const p = payload({ source: { kind: 'sentence', text: 'A booking site [mock:slow]' } });
      const live = runs.run(p);
      expect(runs.run(p)).toBe(live);
      await new Promise((r) => setTimeout(r, 50));
      expect(runs.cancel({ requestId: p.requestId })).toEqual({ cancelled: true });
      expect(await live).toMatchObject({ outcome: 'failed', code: 'cancelled' });
    } finally {
      delete process.env.AOM_MOCK_STEP_MS;
    }
  });

  it('a payload that is not valid is refused', async () => {
    const r = await new PlanRuns(setup()).run({ requestId: 'x' });
    expect(r).toMatchObject({ outcome: 'failed', code: 'error' });
  });
});

describe("parsing Ada's answer", () => {
  it('needs the marker, JSON and the right shape', () => {
    expect(parsePlanAnswer('no marker')).toBeNull();
    expect(parsePlanAnswer('===PLAN-JSON===\n{not json')).toBeNull();
    expect(parsePlanAnswer('===PLAN-JSON===\n{"kind":"plan","name":"x"}')).toBeNull();
    expect(
      parsePlanAnswer('===PLAN-JSON===\n```json\n{"kind":"question","question":"I need to know more."}\n```'),
    ).toEqual({ kind: 'question', question: 'I need to know more.' });
    expect(
      planResultFromText(payload(), '===PLAN-JSON===\n{"kind":"question","question":"What?"}'),
    ).toMatchObject({
      outcome: 'failed',
      code: 'bad_output',
    });
  });

  it('the prompt carries the sentence, the answers and the taken keys', () => {
    const text = renderPlanPrompt(
      payload({
        exchanges: [{ question: 'I need to know who uses it.', answer: 'Customers' }],
        facts: {
          workstationId: WS,
          computerName: 'Studio',
          repoOwner: null,
          takenKeys: ['WEB'],
          seats: null,
        },
      }),
    );
    expect(text).toContain('<!--project-plan-->');
    expect(text).toContain('A booking site for my hair salon');
    expect(text).toContain('A: Customers');
    expect(text).toContain('Taken keys: WEB');
  });
});
