import {
  type BootstrapJobDto,
  BootstrapJobDtoSchema,
  type BootstrapJobState,
  type BootstrapStepKey,
  type ProjectDto,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { z } from 'zod';
import { getActiveOrgId } from '../../lib/activeOrg.ts';
import { del, get, post, put } from '../client.ts';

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
export function useOpenBootstrapJobs(opts?: { enabled?: boolean }) {
  return useQuery({
    queryKey: OPEN_BOOTSTRAP_KEY,
    queryFn: () => get('/bootstrap-jobs', z.array(BootstrapJobDtoSchema)),
    refetchInterval: 5_000,
    enabled: opts?.enabled ?? true,
  });
}

/** A project whose setup job is not done, as the viewer may see it (see `ProjectDto.setup`). */
export type ProjectSetup =
  | { canContinue: false }
  | { canContinue: true; jobId: string; needsYou: boolean; job?: BootstrapJobDto };

/**
 * The open setup of each of `projects` (null: none). The projects list says which projects have one; the open jobs
 * (asked only when the viewer may continue one of them) add the live step detail and drop a job that is done since the
 * list was read, at once, and then refresh both once.
 */
export function useProjectSetups(projects: readonly ProjectDto[]): (p: ProjectDto) => ProjectSetup | null {
  const qc = useQueryClient();
  const mine = projects.some((p) => p.setup?.jobId);
  const open = useOpenBootstrapJobs({ enabled: mine });
  const byProject = new Map((open.data ?? []).map((j) => [j.projectId, j]));
  const stale = mine && open.isSuccess && projects.some((p) => p.setup?.jobId && !byProject.has(p.id));
  useEffect(() => {
    if (!stale) return;
    qc.invalidateQueries({ queryKey: ['projects'] });
    qc.invalidateQueries({ queryKey: OPEN_BOOTSTRAP_KEY });
  }, [stale, qc]);
  return (p) => {
    const s = p.setup;
    if (!s) return null;
    if (!s.jobId) return { canContinue: false };
    const job = byProject.get(p.id);
    if (mine && open.isSuccess && !job) return null;
    return {
      canContinue: true,
      jobId: s.jobId,
      needsYou: job ? job.state === 'failed' || job.steps.some((st) => !!st.needsYou) : !!s.needsYou,
      ...(job ? { job } : {}),
    };
  };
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

/** How often the open setup page tells the server it is still open (the mark runs out after 45 s without one). */
export const SETUP_PAGE_HEARTBEAT_MS = 15_000;

/** The page-open mark ends even when the tab closes: a request the browser still sends while the page goes away. */
function closeMarkOnLeave(jobId: string): void {
  const org = getActiveOrgId();
  void fetch(`/api/bootstrap-jobs/${jobId}/page-open`, {
    method: 'DELETE',
    credentials: 'include',
    keepalive: true,
    headers: org ? { 'x-aom-org': org } : {},
  }).catch(() => undefined);
}

/**
 * While the setup page of `jobId` is shown and the job runs, its questions are answered here: the server keeps them
 * quiet on Home and in pushes for this person. The mark is renewed every 15 s while the page is visible and removed
 * when the page is hidden, left or the job is done; it also runs out by itself, so it never outlives the page.
 */
export function useSetupPageOpen(jobId: string, active: boolean) {
  useEffect(() => {
    if (!jobId || !active) return;
    const open = () => {
      if (document.visibilityState === 'visible')
        void put(`/bootstrap-jobs/${jobId}/page-open`, {}).catch(() => undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') open();
      else closeMarkOnLeave(jobId);
    };
    const onHide = () => closeMarkOnLeave(jobId);
    open();
    const timer = setInterval(open, SETUP_PAGE_HEARTBEAT_MS);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onHide);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onHide);
      void del(`/bootstrap-jobs/${jobId}/page-open`).catch(() => undefined);
    };
  }, [jobId, active]);
}
