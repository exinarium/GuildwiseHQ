/** The caller's project plan draft in the active organization. Nothing is created until "Start the project". */
import {
  type PlanDraftDto,
  PlanDraftDtoSchema,
  type PlanSource,
  type ProjectPlan,
  type StartFromPlanResponse,
  StartFromPlanResponseSchema,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, post, put } from '../client.ts';

export const PLAN_DRAFT_KEY = ['project-plan'] as const;

/** The draft, or null when there is none. Polls every 3 s while Ada is drafting. */
export function usePlanDraft() {
  return useQuery({
    queryKey: PLAN_DRAFT_KEY,
    queryFn: async () => (await get<PlanDraftDto | null>('/project-plan', PlanDraftDtoSchema)) ?? null,
    refetchInterval: (q) => (q.state.data?.state === 'drafting' ? 3000 : false),
  });
}

function useDraftMutation<V>(fn: (v: V) => Promise<PlanDraftDto>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => qc.setQueryData(PLAN_DRAFT_KEY, d),
  });
}

export const useStartPlanDraft = () =>
  useDraftMutation((v: { source: PlanSource; workstationId?: string }) =>
    post<PlanDraftDto>('/project-plan', v),
  );

export const useEditPlan = () =>
  useDraftMutation((v: { version: number; plan: ProjectPlan }) => put<PlanDraftDto>('/project-plan', v));

export const useAnswerPlanQuestion = () =>
  useDraftMutation((v: { version: number; answer: string }) =>
    post<PlanDraftDto>('/project-plan/answer', v),
  );

export const useRetryPlan = () => useDraftMutation(() => post<PlanDraftDto>('/project-plan/retry', {}));

export const useRedraftPlan = () =>
  useDraftMutation((v: { version: number; source: PlanSource }) =>
    post<PlanDraftDto>('/project-plan/redraft', v),
  );

export function useDiscardPlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => del('/project-plan'),
    onSuccess: () => qc.setQueryData(PLAN_DRAFT_KEY, null),
  });
}

export function useStartFromPlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { version: number }) =>
      post<StartFromPlanResponse>('/project-plan/start', v, StartFromPlanResponseSchema),
    onSuccess: () => {
      qc.setQueryData(PLAN_DRAFT_KEY, null);
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}
