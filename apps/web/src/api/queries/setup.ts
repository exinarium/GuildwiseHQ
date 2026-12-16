import { SetupChecklistSchema } from '@aom/shared';
import { useQuery } from '@tanstack/react-query';
import { get } from '../client.ts';

export const setupKey = ['setup-checklist'] as const;

/**
 * The organization's setup (the setup hub's steps), computed on the server from real state. Live events refresh it;
 * besides that it is refetched now and then. `live` (the setup hub itself) refetches on every visit and follows a
 * waiting step every 5 seconds (an install reports no event while it runs).
 */
export function useSetupChecklist(enabled = true, opts: { live?: boolean } = {}) {
  return useQuery({
    queryKey: setupKey,
    queryFn: () => get('/setup-checklist', SetupChecklistSchema),
    enabled,
    ...(opts.live
      ? {
          staleTime: 0,
          refetchOnMount: 'always' as const,
          refetchInterval: (q: { state: { data?: { hub: { steps: { state: string }[] } | null } } }) =>
            q.state.data?.hub?.steps.some((s) => s.state === 'waiting') ? 5_000 : 20_000,
        }
      : { staleTime: 15_000, refetchInterval: 60_000 }),
  });
}
