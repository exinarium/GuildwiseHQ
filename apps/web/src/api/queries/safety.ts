import {
  type SafetyChange,
  type WorkstationSafetyResponse,
  WorkstationSafetyResponseSchema,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post } from '../client.ts';

const safetyKey = (id: string) => ['workstation', id, 'safety'] as const;

/** The safety settings the computer last reported, and the last change asked. Polls while a change waits for the passkey. */
export function useWorkstationSafety(workstationId: string) {
  return useQuery({
    queryKey: safetyKey(workstationId),
    queryFn: () =>
      get<WorkstationSafetyResponse>(
        `/workstations/${workstationId}/safety`,
        WorkstationSafetyResponseSchema,
      ),
    refetchInterval: (q) => (q.state.data?.request?.status === 'sent' ? 3_000 : false),
  });
}

/** Proposes a change of the safety settings. The computer holds it until its approval passkey is touched there. */
export function useRequestSafetyChange(workstationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (change: SafetyChange) =>
      post<{ id: string; commandId: string }>(`/workstations/${workstationId}/safety-requests`, change),
    onSettled: () => qc.invalidateQueries({ queryKey: safetyKey(workstationId) }),
  });
}
