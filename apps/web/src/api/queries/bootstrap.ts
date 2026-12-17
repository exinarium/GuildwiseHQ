import { type BootstrapJobDto, BootstrapJobDtoSchema, type BootstrapStepKey } from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { get, post } from '../client.ts';

export const bootstrapKey = (id: string) => ['bootstrap-job', id] as const;
export const OPEN_BOOTSTRAP_KEY = ['bootstrap-jobs', 'open'] as const;

/** One job, followed while it runs (2 s), while it waits on a failed step (10 s), and not at all once it is done. */
export function useBootstrapJob(jobId: string) {
  return useQuery({
    queryKey: bootstrapKey(jobId),
    queryFn: () => get(`/bootstrap-jobs/${jobId}`, BootstrapJobDtoSchema),
    refetchInterval: (q) =>
      q.state.data?.state === 'done' ? false : q.state.data?.state === 'failed' ? 10_000 : 2_000,
  });
}

/** The organization's jobs that are not done: Home shows the progress of each. */
export function useOpenBootstrapJobs() {
  return useQuery({
    queryKey: OPEN_BOOTSTRAP_KEY,
    queryFn: () => get('/bootstrap-jobs', z.array(BootstrapJobDtoSchema)),
    refetchInterval: 5_000,
  });
}

function useStepAction(jobId: string, action: 'retry' | 'skip') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (step: BootstrapStepKey) =>
      post<BootstrapJobDto>(`/bootstrap-jobs/${jobId}/steps/${step}/${action}`, {}, BootstrapJobDtoSchema),
    onSuccess: (job) => {
      qc.setQueryData(bootstrapKey(jobId), job);
      qc.invalidateQueries({ queryKey: OPEN_BOOTSTRAP_KEY });
    },
    // a refused action (the step moved on) reloads the job
    onError: () => qc.invalidateQueries({ queryKey: bootstrapKey(jobId) }),
  });
}
export const useRetryStep = (jobId: string) => useStepAction(jobId, 'retry');
export const useSkipStep = (jobId: string) => useStepAction(jobId, 'skip');

export function useAskAtlas(jobId: string) {
  return useMutation({
    mutationFn: (step: BootstrapStepKey) => post(`/bootstrap-jobs/${jobId}/steps/${step}/ask-atlas`, {}),
  });
}
