import type { MergeCheckLogDto } from '@aom/shared';
import { useQuery } from '@tanstack/react-query';
import { get } from '../client.ts';

/** The stored output tail of one suite of a card's merge check, fetched when asked for. */
export function useMergeCheckLog(cardId: string, checkId: string, suite: string, enabled: boolean) {
  return useQuery({
    queryKey: ['merge-check-log', cardId, checkId, suite],
    queryFn: () =>
      get<MergeCheckLogDto>(
        `/cards/${cardId}/merge-checks/${checkId}/log?suite=${encodeURIComponent(suite)}`,
      ),
    enabled,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}
