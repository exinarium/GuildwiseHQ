import { type CopyAddressDto, CopyAddressDtoSchema, type MeResponse } from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { ApiError, get, post } from '../client.ts';
import { meKey } from './auth.ts';

export const copyAddressKey = (projectId: string) => ['copy-addresses', projectId] as const;

/**
 * The addresses of a project's running copies. Only the owner may read them: anyone else gets 403 and `data` stays empty,
 * so the screens show nothing. Followed every 5 seconds while a copy is starting, otherwise once a minute.
 */
export function useCopyAddresses(projectId: string | null | undefined, enabled = true) {
  return useQuery<CopyAddressDto[]>({
    queryKey: copyAddressKey(projectId ?? ''),
    enabled: !!projectId && enabled,
    retry: (n, e) => !(e instanceof ApiError && (e.status === 403 || e.status === 404)) && n < 2,
    staleTime: 4_000,
    refetchInterval: (q) =>
      Array.isArray(q.state.data) && q.state.data.some((a) => a.state === 'waiting') ? 5_000 : 60_000,
    queryFn: () => get(`/projects/${projectId}/copy-addresses`, z.array(CopyAddressDtoSchema)),
  });
}

/**
 * Whether the signed-in user is the owner of the active organization, read from what the app shell already loaded: it never
 * asks the server, so a screen that only shows an address for the owner makes no request of its own for anyone else.
 */
export function useIsOwnerCached(): boolean {
  const me = useQuery<MeResponse | null>({ queryKey: meKey, enabled: false });
  return me.data?.activeOrg?.role === 'owner';
}

/** "Try again" on the starter's address. */
export function useRetryCopyAddress(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => post(`/copy-addresses/${id}/retry`, undefined, CopyAddressDtoSchema),
    onSettled: () => qc.invalidateQueries({ queryKey: copyAddressKey(projectId) }),
  });
}
