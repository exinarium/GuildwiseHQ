import {
  type AiCapacityResponse,
  AiCapacityResponseSchema,
  AiPlanCapacityListSchema,
  type AiPlanId,
  type SetAiPlanChoiceRequest,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, put } from '../client.ts';

/**
 * How many agents the organization's AI plans run at once, and the viewer's own accounts with their plan.
 * The workstation stream and presence refresh it; it also polls lightly (as the computers list does) because a
 * computer reports its sign-ins a moment after they happen.
 */
export function useAiCapacity(
  opts: {
    refetchInterval?: number | false | ((data: AiCapacityResponse | undefined) => number | false);
  } = {},
) {
  const interval = opts.refetchInterval ?? 5000;
  return useQuery({
    queryKey: ['ai-capacity'],
    queryFn: () => get('/ai-capacity', AiCapacityResponseSchema),
    refetchInterval: typeof interval === 'function' ? (q) => interval(q.state.data) : interval,
  });
}

/** The capacity table (plan names and numbers). */
export function useAiPlans() {
  return useQuery({ queryKey: ['ai-plans'], queryFn: () => get('/ai-plans', AiPlanCapacityListSchema) });
}

/**
 * The owner chooses the plan of an account (the computer cannot read it, or Change). The capacity is refetched before
 * the mutation settles, so a picker closed on success shows the new plan at once.
 */
export function useSetAiPlanChoice(workstationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: SetAiPlanChoiceRequest) => put(`/workstations/${workstationId}/ai-plan`, b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ai-capacity'] }),
  });
}

/** The operator's table (super admin). */
export function usePlatformAiPlans() {
  return useQuery({
    queryKey: ['platform-ai-plans'],
    queryFn: () => get('/platform/ai-plans', AiPlanCapacityListSchema),
  });
}

export function useSetAiPlanCapacity() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { planId: AiPlanId; agentsAtOnce: number | null }) =>
      put(`/platform/ai-plans/${b.planId}`, { agentsAtOnce: b.agentsAtOnce }, AiPlanCapacityListSchema),
    onSuccess: () => {
      for (const key of ['platform-ai-plans', 'ai-plans', 'ai-capacity'])
        void qc.invalidateQueries({ queryKey: [key] });
    },
  });
}
