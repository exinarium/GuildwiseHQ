import { type AiSeats, type HireCrewRequest, HireCrewResponseSchema } from '@aom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { post } from '../client.ts';
import { useAiCapacity } from './ai-capacity.ts';

/** Hires a whole crew in one call; the Team screen refetches, so the agents show with no reload. */
export function useHireCrew() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: HireCrewRequest) => post('/crews/hire', b, HireCrewResponseSchema),
    onSuccess: () => {
      for (const key of ['agents', 'hr', 'org-chart', 'workstations', 'ai-capacity'])
        void qc.invalidateQueries({ queryKey: [key] });
    },
  });
}

/**
 * How many agents the organization's AI plan runs at once (the operator's table and the plan of each AI sign-in, worked
 * out on the server; no sign-in leaves the computers): `waiting` while it loads, `unknown` when it cannot be loaded or a
 * plan is not known.
 */
export function useAiSeats(): AiSeats {
  const cap = useAiCapacity();
  // A refetch of a failed query reads as pending again; once it has failed it stays `unknown`, or the card's own
  // plan link (a second reader of the query) would restart the request on every change of state.
  if (cap.isPending && !cap.errorUpdatedAt) return { state: 'waiting' };
  if (cap.isError || cap.isPending || !cap.data?.org) return { state: 'unknown' };
  return cap.data.org;
}

/** The viewer has an account whose plan they can choose (the "Choose your plan" link). */
export function useHasPlanToChoose(): boolean {
  const cap = useAiCapacity();
  return !!cap.data?.accounts?.some((a) => a.candidates.length > 0);
}
