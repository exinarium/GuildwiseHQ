import {
  type AcknowledgeAllCeoDecisionsResponse,
  type AnswerDeskItemRequest,
  type AnswerDeskItemResponse,
  type CompensationResult,
  type CorrectCeoDecisionRequest,
  type DeskHistoryResponse,
  DeskHistoryResponseSchema,
  type DeskListResponse,
  DeskListResponseSchema,
  type MarkDeskItemsReadResponse,
  type ResolveDeskItemRequest,
  type RestoreDeskItemsResponse,
} from '@aom/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post, qs } from '../client.ts';

export function useDesk(
  opts: {
    projectId?: string;
    status?: 'open' | 'closed' | 'all';
    /** Only the items you snoozed (the Snoozed view). */
    snoozed?: boolean;
    enabled?: boolean;
  } = {},
) {
  const status = opts.status ?? 'open';
  return useQuery({
    queryKey: ['desk', opts.projectId ?? 'all', status, ...(opts.snoozed ? ['snoozed'] : [])],
    queryFn: () =>
      get<DeskListResponse>(
        `/desk${qs({ projectId: opts.projectId, status, snoozed: opts.snoozed ? 'true' : undefined })}`,
        DeskListResponseSchema,
      ),
    enabled: opts.enabled ?? true,
  });
}

/** What you decided: the closed items you could act on, newest first, a page at a time. */
export function useDeskHistory(opts: { projectId?: string } = {}) {
  return useInfiniteQuery({
    queryKey: ['desk', 'history', opts.projectId ?? 'all'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      get<DeskHistoryResponse>(
        `/desk/history${qs({ projectId: opts.projectId, cursor: pageParam })}`,
        DeskHistoryResponseSchema,
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

function useDeskAction<V, R = unknown>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      for (const key of ['desk', 'board', 'card', 'ledger']) void qc.invalidateQueries({ queryKey: [key] });
    },
  });
}

export const useAnswerDeskItem = () =>
  useDeskAction((v: { id: string; body: AnswerDeskItemRequest }) =>
    post<AnswerDeskItemResponse>(`/desk/${v.id}/answer`, v.body),
  );
export const useResolveDeskItem = () =>
  useDeskAction((v: { id: string; body: ResolveDeskItemRequest }) => post(`/desk/${v.id}/resolve`, v.body));
export const useDismissDeskItem = () => useDeskAction((id: string) => post(`/desk/${id}/dismiss`, {}));
/** Mark all as read (and the one-click Dismiss of an FYI item): one request with the ids shown. */
export const useMarkDeskItemsRead = () =>
  useDeskAction((ids: string[]) => post<MarkDeskItemsReadResponse>('/desk/mark-read', { ids }));
/** Restore (and Undo): dismissed-as-read items back on the Desk. */
export const useRestoreDeskItems = () =>
  useDeskAction((ids: string[]) => post<RestoreDeskItemsResponse>('/desk/restore', { ids }));

/** CEO decisions: acknowledge one, acknowledge all, or correct one (the CEO learns from the correction). */
export const useAcknowledgeCeoDecision = () =>
  useDeskAction((id: string) => post(`/desk/${id}/ceo-decision/acknowledge`, {}));
export const useAcknowledgeAllCeoDecisions = () =>
  useDeskAction<void, AcknowledgeAllCeoDecisionsResponse>(() =>
    post<AcknowledgeAllCeoDecisionsResponse>('/desk/ceo-decisions/acknowledge-all', {}),
  );
export const useCorrectCeoDecision = () =>
  useDeskAction(
    (v: {
      id: string;
      body: Omit<CorrectCeoDecisionRequest, 'compensate' | 'applyNow'> & {
        applyNow?: boolean;
        compensate?: boolean;
      };
    }) =>
      post<{ applied: string | null; compensation: CompensationResult | null }>(
        `/desk/${v.id}/ceo-decision/correct`,
        v.body,
      ),
  );
