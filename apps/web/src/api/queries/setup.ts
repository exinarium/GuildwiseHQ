import { type MeResponse, type SetupChecklist, SetupChecklistSchema } from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, put } from '../client.ts';
import { meKey } from './auth.ts';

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

/** Setup pages inside the shell: the first tour never opens on them (the person is in the middle of setting up). */
const SETUP_FLOW = /^\/(start(\/|$)|new(\/|$))/;

/**
 * The setup hub was shown to this person: `/` stops sending them to `/start` by itself (kept on the server, so it
 * holds on every device). The cache says so at once; a refetch already under way is cancelled first, so it cannot
 * bring `landOnStart` back and bounce the person to the setup when they leave it.
 */
export function useMarkSetupStartSeen() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => put('/setup-checklist/start-seen', {}, SetupChecklistSchema),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: setupKey });
      qc.setQueryData<SetupChecklist>(setupKey, (c) =>
        c?.hub ? { ...c, hub: { ...c.hub, landOnStart: false } } : c,
      );
      qc.setQueryData<MeResponse | null>(meKey, (me) =>
        me ? { ...me, user: { ...me.user, setupStartSeen: true } } : me,
      );
    },
    onSuccess: (c) => qc.setQueryData(setupKey, c),
  });
}

/**
 * Whether the first-login tour must wait on this address: it opens only on the normal menu. It waits on the setup
 * pages (`/start/*`, and `/new*` while the first project is being set up), on every address while the setup is not
 * known yet, and on every address while the setup is still the organization's next step (`hub.landOnStart`), so a
 * person who leaves the setup page for, say, the add-a-computer window does not get the tour on top of it.
 */
export function holdTourAt(
  pathname: string,
  setup: { isPending: boolean; data?: { hub: { landOnStart: boolean } | null } },
): boolean {
  if (SETUP_FLOW.test(pathname)) return true;
  if (setup.isPending && !setup.data) return true;
  return !!setup.data?.hub?.landOnStart;
}
