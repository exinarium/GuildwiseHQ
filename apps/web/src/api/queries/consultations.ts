import {
  type ConsultationDetailDto,
  ConsultationDetailDtoSchema,
  type ConsultationSearchResponse,
  ConsultationSearchResponseSchema,
  type ConsultationShareResponse,
  ConsultationShareResponseSchema,
} from '@aom/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post, qs } from '../client.ts';

export interface ConsultationFilters {
  projectId?: string;
  cardRef?: string;
  agentId?: string;
  q?: string;
  outcome?: 'answer' | 'decision' | 'no_answer' | 'open';
  from?: string;
  to?: string;
}

/** Consultations of the organization the caller may read, newest first, a page at a time. */
export function useConsultationSearch(f: ConsultationFilters) {
  return useInfiniteQuery({
    queryKey: ['consultations', f],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      get<ConsultationSearchResponse>(
        `/consultations${qs({
          projectId: f.projectId || undefined,
          cardRef: f.cardRef?.trim() || undefined,
          agentId: f.agentId || undefined,
          q: f.q?.trim() || undefined,
          outcome: f.outcome || undefined,
          from: f.from || undefined,
          to: f.to || undefined,
          cursor: pageParam,
        })}`,
        ConsultationSearchResponseSchema,
      ),
    getNextPageParam: (last) => last.next ?? undefined,
  });
}

export function useConsultation(id: string | undefined) {
  return useQuery({
    queryKey: ['consultation', id],
    enabled: !!id,
    retry: false,
    queryFn: () => get<ConsultationDetailDto>(`/consultations/${id}`, ConsultationDetailDtoSchema),
  });
}

/** An Owner or Admin records the outcome in the ledger (one entry per project the consultation touches). */
export function useShareConsultation(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      post<ConsultationShareResponse>(`/consultations/${id}/share`, {}, ConsultationShareResponseSchema),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['consultation', id] });
      void qc.invalidateQueries({ queryKey: ['consultations'] });
      void qc.invalidateQueries({ queryKey: ['ledger'] });
    },
  });
}
