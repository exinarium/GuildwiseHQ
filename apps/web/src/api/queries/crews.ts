import { type AiSeats, aiSeatsOf, type HireCrewRequest, HireCrewResponseSchema } from '@aom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { post } from '../client.ts';
import { useWorkstations } from './workstations.ts';

/** Hires a whole crew in one call; the Team screen refetches, so the agents show with no reload. */
export function useHireCrew() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: HireCrewRequest) => post('/crews/hire', b, HireCrewResponseSchema),
    onSuccess: () => {
      for (const key of ['agents', 'hr', 'org-chart', 'workstations'])
        void qc.invalidateQueries({ queryKey: [key] });
    },
  });
}

/**
 * How many agents the user's AI plan runs at once, from what the computers already report about the AI sign-ins. Nothing is
 * asked of a model and no sign-in is read: `waiting` until the computers have loaded, `unknown` when a plan cannot be sized.
 */
export function useAiSeats(): AiSeats {
  const stations = useWorkstations();
  if (stations.isPending) return { state: 'waiting' };
  if (stations.isError || !stations.data) return { state: 'unknown' };
  return aiSeatsOf(stations.data);
}
