/** The caller's app drafts (Describe an app). Nothing is live until "Make it live". */
import {
  type AppDraftAnswer,
  type AppDraftDto,
  AppDraftDtoSchema,
  type AppDraftListItem,
  type AppLiveResponse,
  AppLiveResponseSchema,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, post } from '../client.ts';

export const APP_DRAFTS_KEY = ['app-drafts'] as const;
const draftKey = (id: string) => [...APP_DRAFTS_KEY, id] as const;

export function useAppDrafts() {
  return useQuery({
    queryKey: APP_DRAFTS_KEY,
    queryFn: async () => (await get<{ items: AppDraftListItem[] }>('/app-drafts')).items,
  });
}

/** One draft. Polls every 3 s while Ada is drafting. */
export function useAppDraft(id: string | undefined) {
  return useQuery({
    queryKey: draftKey(id ?? ''),
    enabled: !!id,
    queryFn: async () => get<AppDraftDto>(`/app-drafts/${id}`, AppDraftDtoSchema),
    refetchInterval: (q) => (q.state.data?.state === 'drafting' ? 3000 : false),
  });
}

function useDraftMutation<V>(fn: (v: V) => Promise<AppDraftDto>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (d) => {
      qc.setQueryData(draftKey(d.id), d);
      qc.invalidateQueries({ queryKey: APP_DRAFTS_KEY, exact: true });
    },
  });
}

export const useStartAppDraft = () =>
  useDraftMutation((v: { description: string; projectId: string; workstationId?: string }) =>
    post<AppDraftDto>('/app-drafts', v),
  );
export const useTweakAppDraft = (id: string) =>
  useDraftMutation((v: { version: number; text: string }) => post<AppDraftDto>(`/app-drafts/${id}/tweak`, v));
export const useAnswerAppDraft = (id: string) =>
  useDraftMutation((v: { version: number; key: string; answer: AppDraftAnswer }) =>
    post<AppDraftDto>(`/app-drafts/${id}/answer`, v),
  );
export const useRetryAppDraft = (id: string) =>
  useDraftMutation(() => post<AppDraftDto>(`/app-drafts/${id}/retry`, {}));

export function useOpenAppDraftPart(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (part: 'form' | 'journey') => post<{ id: string }>(`/app-drafts/${id}/open`, { part }),
    onSuccess: () => qc.invalidateQueries({ queryKey: draftKey(id) }),
  });
}

export function useMakeAppLive(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { version: number }) =>
      post<AppLiveResponse>(`/app-drafts/${id}/live`, v, AppLiveResponseSchema),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: draftKey(id) });
      qc.invalidateQueries({ queryKey: ['forms'] });
      qc.invalidateQueries({ queryKey: ['journeys'] });
    },
  });
}

export function useDiscardAppDraft() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => del(`/app-drafts/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: APP_DRAFTS_KEY }),
  });
}
