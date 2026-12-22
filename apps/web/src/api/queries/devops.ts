import {
  type CancelDevOpsRequest,
  type CreateDevOpsRequest,
  type DevOpsRequestActionResponse,
  type DevOpsRequestDetail,
  DevOpsRequestDetailSchema,
  DevOpsRequestsResponseSchema,
  type PatchDevOpsAccessRequest,
  type ResolveDevOpsApprovalRequest,
  type RunHygieneResponse,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { encryptForRunner } from '../../lib/runner-seal.ts';
import { get, patch, post, put, qs } from '../client.ts';

export { encryptForRunner };

export function useDevOpsRequests(filter?: string | { workstationId?: string; cardId?: string }) {
  const f = typeof filter === 'string' ? { workstationId: filter } : (filter ?? {});
  return useQuery({
    queryKey: ['devops', 'requests', f.workstationId ?? 'all', f.cardId ?? 'any'],
    queryFn: async () =>
      (
        await get(
          `/devops/requests${qs({ workstationId: f.workstationId, cardId: f.cardId })}`,
          DevOpsRequestsResponseSchema,
        )
      ).requests,
    refetchInterval: 5000,
  });
}

function invalidateAfterAction(qc: ReturnType<typeof useQueryClient>) {
  for (const key of ['devops', 'desk', 'card', 'cards', 'board', 'workstations'])
    void qc.invalidateQueries({ queryKey: [key] });
}

/** Cancel a DevOps request (the same command from the card, the Desk, the requests list and the approvals page). */
export function useCancelDevOpsRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string } & CancelDevOpsRequest) =>
      post<DevOpsRequestActionResponse>(`/devops/requests/${v.id}/cancel`, {
        source: v.source,
        ...(v.note ? { note: v.note } : {}),
      }),
    onSuccess: () => invalidateAfterAction(qc),
  });
}

/** Retry a failed or cancelled DevOps request: the same request, a new attempt. */
export function useRetryDevOpsRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; source: CancelDevOpsRequest['source'] }) =>
      post<DevOpsRequestActionResponse>(`/devops/requests/${v.id}/retry`, { source: v.source }),
    onSuccess: () => invalidateAfterAction(qc),
  });
}

export function useDevOpsRequest(id: string | null) {
  return useQuery({
    queryKey: ['devops', 'request', id],
    enabled: !!id,
    queryFn: () => get<DevOpsRequestDetail>(`/devops/requests/${id}`, DevOpsRequestDetailSchema),
    refetchInterval: 5000,
  });
}

const RequestWorkstationSchema = z.object({ request: z.object({ workstationId: z.string() }) });

/** The workstation a DevOps request runs on, read once: a `?devopsRequest=<id>` link opens that workstation's row. */
export function useDevOpsRequestWorkstation(id: string | null) {
  return useQuery({
    queryKey: ['devops', 'request-workstation', id],
    enabled: !!id,
    queryFn: () => get(`/devops/requests/${id}`, RequestWorkstationSchema),
    select: (d) => d.request.workstationId,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function useCreateDevOpsRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: CreateDevOpsRequest) => post<DevOpsRequestDetail>('/devops/requests', b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['devops'] }),
  });
}

export function useResolveDevOpsApproval() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string } & ResolveDevOpsApprovalRequest) =>
      post<DevOpsRequestDetail>(`/devops/requests/${v.id}/resolve`, {
        resolution: v.resolution,
        ...(v.note ? { note: v.note } : {}),
        ...(v.scope ? { scope: v.scope } : {}),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['devops'] });
      void qc.invalidateQueries({ queryKey: ['desk'] });
    },
  });
}

export function usePatchDevOpsAccess() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { workstationId: string; body: PatchDevOpsAccessRequest }) =>
      patch(`/workstations/${v.workstationId}/devops-access`, v.body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workstations'] }),
  });
}

export function useResetAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) => post(`/agents/${agentId}/reset`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['agents'] }),
  });
}

/** Repository hygiene (docs/design/phases.md addendum): the cadence of the scheduled job. */
export function useSetHygieneInterval() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { workstationId: string; intervalHours: number }) =>
      put(`/workstations/${v.workstationId}/hygiene`, { intervalHours: v.intervalHours }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workstations'] }),
  });
}

/** Check the rights ticked on the DevOps engineer on the machine itself. */
export function useVerifyRights() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (workstationId: string) => post(`/workstations/${workstationId}/verify-rights`, {}),
    // The list now says "checking" (rightsCheck); it keeps polling until the runner's answer, an error or the timeout.
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workstations'] }),
  });
}

/** "Run hygiene now". */
export function useRunHygiene() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (workstationId: string) =>
      post<RunHygieneResponse>(`/workstations/${workstationId}/hygiene/run`, {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['devops'] });
      qc.invalidateQueries({ queryKey: ['workstations'] });
    },
  });
}
