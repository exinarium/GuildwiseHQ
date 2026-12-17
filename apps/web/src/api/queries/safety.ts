import type { SafetyChange } from '@aom/shared';
import { useMutation } from '@tanstack/react-query';
import { post } from '../client.ts';

/** Proposes a change of the safety settings. The computer holds it until its approval passkey is touched there. */
export function useRequestSafetyChange(workstationId: string) {
  return useMutation({
    mutationFn: (change: SafetyChange) =>
      post<{ commandId: string }>(`/workstations/${workstationId}/safety-requests`, change),
  });
}
