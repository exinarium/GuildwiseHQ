import type {
  CreateWebhookRequest,
  UpdateWebhookRequest,
  WebhookDeliveryDto,
  WebhookSubscriptionDto,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, patch, post } from '../client.ts';

const KEY = ['org-webhooks'] as const;

export const useOrgWebhooks = () =>
  useQuery({
    queryKey: KEY,
    queryFn: async () => (await get<{ webhooks: WebhookSubscriptionDto[] }>('/org/webhooks')).webhooks,
  });

/** The secret is returned to the caller only: `gcTime: 0` keeps it out of the query cache. */
export function useCreateOrgWebhook() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (v: CreateWebhookRequest & { keyId: string }) =>
      post<{ webhook: WebhookSubscriptionDto; secret: string }>('/org/webhooks', v),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useUpdateOrgWebhook() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string } & UpdateWebhookRequest) => {
      const { id, ...body } = v;
      return patch<{ webhook: WebhookSubscriptionDto }>(`/org/webhooks/${id}`, body);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useRotateOrgWebhookSecret() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (id: string) =>
      post<{ webhook: WebhookSubscriptionDto; secret: string }>(`/org/webhooks/${id}/rotate-secret`),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useDeleteOrgWebhook() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => del<void>(`/org/webhooks/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function usePingOrgWebhook(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => post<{ delivery: WebhookDeliveryDto }>(`/org/webhooks/${id}/ping`),
    onSuccess: () => qc.invalidateQueries({ queryKey: [...KEY, id, 'deliveries'] }),
  });
}

export const useWebhookDeliveries = (id: string | null, status: string, cursor: string | null) =>
  useQuery({
    queryKey: [...KEY, id, 'deliveries', status, cursor],
    enabled: !!id,
    queryFn: () =>
      get<{ data: WebhookDeliveryDto[]; nextCursor: string | null }>(
        `/org/webhooks/${id}/deliveries?limit=20${status ? `&status=${status}` : ''}${cursor ? `&cursor=${cursor}` : ''}`,
      ),
  });

export function useRedeliver(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (deliveryId: string) =>
      post<{ delivery: WebhookDeliveryDto }>(`/org/webhooks/${id}/deliveries/${deliveryId}/redeliver`),
    onSuccess: () => qc.invalidateQueries({ queryKey: [...KEY, id, 'deliveries'] }),
  });
}
