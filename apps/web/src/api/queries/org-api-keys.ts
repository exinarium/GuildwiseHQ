import type { CreateOrgApiKeyRequest, OrgApiKeyDto } from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post } from '../client.ts';

export interface OrgApiKeyAuditEntry {
  at: string;
  kind: 'event' | 'request';
  what: string;
  actor: string;
  result: string;
}

const KEY = ['org-api-keys'] as const;

export const useOrgApiKeys = () =>
  useQuery({
    queryKey: KEY,
    queryFn: async () => (await get<{ keys: OrgApiKeyDto[] }>('/org/api-keys')).keys,
  });

export const useOrgApiKeyAudit = (id: string | null) =>
  useQuery({
    queryKey: [...KEY, id, 'audit'],
    enabled: !!id,
    queryFn: async () => (await get<{ entries: OrgApiKeyAuditEntry[] }>(`/org/api-keys/${id}/audit`)).entries,
  });

/**
 * Creates a key. The response holds the secret, which is returned to the caller only: it is deliberately not written
 * to the query cache (the list is refetched instead).
 */
export function useCreateOrgApiKey() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (
      v: Omit<CreateOrgApiKeyRequest, 'cardAccess' | 'ipAllowList'> &
        Partial<Pick<CreateOrgApiKeyRequest, 'cardAccess' | 'ipAllowList'>>,
    ) => post<{ key: OrgApiKeyDto; secret: string }>('/org/api-keys', v),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useRevokeOrgApiKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => post<{ key: OrgApiKeyDto }>(`/org/api-keys/${id}/revoke`),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
