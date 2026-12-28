import {
  type OrgHealthCheckResponse,
  OrgHealthCheckResponseSchema,
  OrgHealthResponseSchema,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post } from '../client.ts';

/** Settings "Is everything working?": every computer of the organization and the checks it last reported. */
export function useOrgHealth() {
  return useQuery({
    queryKey: ['org-health'],
    queryFn: () => get('/org/health', OrgHealthResponseSchema),
    // every 10 s while a computer is checking, else every minute
    refetchInterval: (q) =>
      q.state.data?.computers?.some((c) => c.check.state === 'checking') ? 10_000 : 60_000,
  });
}

/** "Check again": the connected computers run their checks now (one request a minute per computer). */
export function useCheckAgain() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (): Promise<OrgHealthCheckResponse> =>
      post('/org/health/check', {}, OrgHealthCheckResponseSchema),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['org-health'] }),
  });
}
