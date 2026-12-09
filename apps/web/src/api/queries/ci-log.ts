import type { CiRunLogDto } from '@aom/shared';
import { useQuery } from '@tanstack/react-query';
import { get } from '../client.ts';

/** The full masked log of one job of a CI run, read live from the workstation that ran it each time it is opened. */
export function useCiRunLog(projectId: string, runId: string, job: number, enabled: boolean) {
  return useQuery({
    queryKey: ['ci-run-log', projectId, runId, job],
    queryFn: () => get<CiRunLogDto>(`/projects/${projectId}/ci-runs/${runId}/jobs/${job}/log`),
    enabled,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}
