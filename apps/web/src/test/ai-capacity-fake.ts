import { aiCapacityOf, aiPlanNumbers, aiPlanTableOf, capacityInputsOf } from '@aom/shared';

/**
 * What `GET /api/ai-capacity` answers for these computers (all the viewer's own), with the shipped table. A legacy
 * `claude_max` plan is read as Max 5x (a three-seat plan), as a current runner reports it with its tier.
 */
export function fakeAiCapacity(
  stations: ReadonlyArray<{ id: string; name?: string; status?: string; runtimes: unknown[] }>,
) {
  const accounts = stations
    .filter((s) => (s.status ?? 'active') === 'active')
    .flatMap((s) =>
      capacityInputsOf(
        { id: s.id, name: s.name ?? 'Computer', mine: true },
        s.runtimes as Parameters<typeof capacityInputsOf>[1],
      ),
    )
    .map((a) =>
      a.plan === 'claude_max' && !a.planFacts ? { ...a, planFacts: { tier: 'default_claude_max_5x' } } : a,
    );
  return aiCapacityOf({ accounts, table: aiPlanNumbers(aiPlanTableOf({})), choices: {} });
}
