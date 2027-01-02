import { HomeSummarySchema } from '@aom/shared';
import { useQuery } from '@tanstack/react-query';
import { get } from '../client.ts';

export const homeKey = ['home'] as const;

/**
 * Home's summary of the active organization. Live events refetch it (ws/invalidate.ts); the 30 s interval covers the
 * changes that emit no event (a computer connecting or going offline).
 */
export function useHomeSummary() {
  return useQuery({
    queryKey: homeKey,
    queryFn: () => get('/home', HomeSummarySchema),
    refetchInterval: 30_000,
  });
}
