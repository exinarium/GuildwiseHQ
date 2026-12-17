import {
  AiCapacityResponseSchema,
  AiPlanCapacityListSchema,
  type AiPlanId,
  type SetAiPlanChoiceRequest,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, put } from '../client.ts';

/** How many agents the organization's AI plans run at once, and the viewer's own accounts with their plan. */
export function useAiCapacity() {
  return useQuery({
    queryKey: ['ai-capacity'],
    queryFn: () => get('/ai-capacity', AiCapacityResponseSchema),
  });
}

/** The capacity table (plan names and numbers). */
export function useAiPlans() {
  return useQuery({ queryKey: ['ai-plans'], queryFn: () => get('/ai-plans', AiPlanCapacityListSchema) });
}

/** The owner chooses the plan of an account whose plan the computer cannot read. */
export function useSetAiPlanChoice(workstationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: SetAiPlanChoiceRequest) => put(`/workstations/${workstationId}/ai-plan`, b),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['ai-capacity'] }),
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
