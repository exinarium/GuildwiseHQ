import {
  type BootstrapJobDto,
  BootstrapJobDtoSchema,
  type BootstrapJobState,
  type BootstrapStepKey,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { get, post } from '../client.ts';

export const bootstrapKey = (id: string) => ['bootstrap-job', id] as const;
export const OPEN_BOOTSTRAP_KEY = ['bootstrap-jobs', 'open'] as const;

/**
 * How often the setup page asks for the job: 2 s while it runs, 5 s while a failed step waits on the person,
 * and not at all once it is done or when the job cannot be read.
 */
export const bootstrapPollMs = (state: BootstrapJobState | undefined, hasError: boolean): number | false =>
  state === 'done' ? false : hasError && !state ? false : state === 'failed' ? 5_000 : 2_000;

/** One job, followed live while it is open (see `bootstrapPollMs`). Leaving the page stops the polling. */
export function useBootstrapJob(jobId: string) {
  return useQuery({
    queryKey: bootstrapKey(jobId),
    queryFn: () => get(`/bootstrap-jobs/${jobId}`, BootstrapJobDtoSchema),
    refetchInterval: (q) => bootstrapPollMs(q.state.data?.state, q.state.status === 'error'),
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

/**
 * "Ask the DevOps engineer to look" on a failed step. The server keeps one open request per step; the job is read
 * again either way, so the step shows the request (open, then finished) from the job itself.
 */
export function useAskDevops(jobId: string) {
  const qc = useQueryClient();
  const reload = () => {
    qc.invalidateQueries({ queryKey: bootstrapKey(jobId) });
    qc.invalidateQueries({ queryKey: OPEN_BOOTSTRAP_KEY });
  };
  return useMutation({
    mutationFn: (step: BootstrapStepKey) => post(`/bootstrap-jobs/${jobId}/steps/${step}/ask-devops`, {}),
    onSuccess: reload,
    onError: reload,
  });
}
