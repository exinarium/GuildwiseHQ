import {
  type ComponentRule,
  type ConnectableForge,
  type ForgeKind,
  type ForgeRepoList,
  ForgeRepoListSchema,
  type GitAccessMethod,
  type GitHubAccessPayload,
  type GitHubAccessRequestDto,
  GitHubAccessStatusDtoSchema,
  type GitSshPayload,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { CHECK_POLL_MS, useAnswerWait, useWaitTimeout, type WaitPhase } from '../../lib/useAnswerWait.ts';
import { get, patch, post } from '../client.ts';

/** "Check again": the workstation re-reads its git logins and reports them (the Workstations list refreshes). */
export function useRecheckGit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (workstationId: string) => post(`/workstations/${workstationId}/git/recheck`, {}),
    onSuccess: () => {
      // The runner answers within a moment; refresh a few times.
      for (const ms of [1500, 4000, 8000])
        setTimeout(() => qc.invalidateQueries({ queryKey: ['workstations'] }), ms);
    },
  });
}

/**
 * The repository picker: asks a workstation for the user's repositories on a connected provider and polls for the
 * answer. The list comes from the provider through the workstation; no credential reaches the server or the browser.
 */
export function useRepoPicker(workstationId: string | undefined, provider: ConnectableForge | undefined) {
  const start = useMutation({
    mutationFn: (search?: string) =>
      post<ForgeRepoList>(
        `/workstations/${workstationId}/git/repos`,
        { provider, ...(search?.trim() ? { search: search.trim() } : {}) },
        ForgeRepoListSchema,
      ),
  });
  const requestId = start.data?.requestId;
  const poll = useQuery({
    enabled: !!workstationId && !!requestId,
    queryKey: ['forge-repos', workstationId, requestId],
    queryFn: () => get(`/workstations/${workstationId}/git/repos/${requestId}`, ForgeRepoListSchema),
    refetchInterval: (q) => (q.state.data && q.state.data.state !== 'pending' ? false : 1500),
  });
  const result = poll.data ?? start.data;
  const [clicks, setClicks] = useState(0);
  const [lastSearch, setLastSearch] = useState<string | undefined>(undefined);
  const waiting = start.isPending || result?.state === 'pending';
  // A list that arrives after the time-out still shows: the poll keeps going while the request is pending.
  const late = useWaitTimeout(waiting ? (requestId ?? `post:${clicks}`) : null);
  const phase: WaitPhase = waiting ? (late ? 'no_answer' : 'waiting') : result ? 'answered' : 'idle';
  const ask = (search?: string) => {
    setClicks((n) => n + 1);
    setLastSearch(search);
    start.mutate(search);
  };
  return { start, result, phase, ask, retry: () => ask(lastSearch) };
}

/**
 * A wait for the workstation's next git report (a "Check again", an SSH action, a GitHub access change): answered when
 * the report stamp `git.checkedAt` changed since the click. Reads the Workstations list again while it waits.
 */
export function useGitReportWait(stamp: string | null | undefined, done?: boolean) {
  const qc = useQueryClient();
  return useAnswerWait({
    stamp: stamp ?? null,
    ...(done !== undefined ? { done } : {}),
    poll: () => qc.invalidateQueries({ queryKey: ['workstations'] }),
  });
}

/**
 * Where one GitHub access change is (pending, done, refused with a reason code, expired), read every CHECK_POLL_MS
 * until it ends. No command id (an older server) reads nothing; a 404 or any error stops reading, so the wait goes on
 * with the report stamp alone.
 */
export function useGitHubAccessStatus(workstationId: string, commandId: string | null) {
  return useQuery({
    enabled: !!commandId,
    queryKey: ['github-access-status', workstationId, commandId],
    queryFn: () =>
      get(`/workstations/${workstationId}/github-access/${commandId}`, GitHubAccessStatusDtoSchema),
    retry: false,
    refetchInterval: (q) =>
      q.state.error || (q.state.data && q.state.data.state !== 'pending') ? false : CHECK_POLL_MS,
  });
}

/** The owner picks (or clears) the git provider of a repository. */
export function useSetRepoForge(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; forge: ForgeKind | null }) =>
      patch(`/projects/${projectId}/repos/${v.repoId}`, { forge: v.forge }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** The owner names (or clears, `null`: the repository's default branch) the main branch pull requests go to. */
export function useSetRepoMainBranch(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; mainBranch: string | null }) =>
      patch(`/projects/${projectId}/repos/${v.repoId}`, { mainBranch: v.mainBranch }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** Opens a pull request from the repository's working branch to its main branch (the workstation does it). */
export function useRequestReleasePr(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (repoId: string) => post(`/projects/${projectId}/repos/${repoId}/release-pr`, {}),
    onSuccess: () => {
      // The workstation answers within a moment; refresh a few times.
      for (const ms of [500, 2000, 5000, 10000, 20000])
        setTimeout(() => qc.invalidateQueries({ queryKey: ['project', projectId] }), ms);
    },
  });
}

/** The owner sets (or clears, `null`) the folder of a repository the project lives in. */
export function useSetRepoProjectPath(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; projectPath: string | null }) =>
      patch(`/projects/${projectId}/repos/${v.repoId}`, { projectPath: v.projectPath }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** The owner picks how a repository is reached (`ssh`, `https`, or `null`: the workstation default of the host). */
export function useSetRepoAccessMethod(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; accessMethod: GitAccessMethod | null }) =>
      patch(`/projects/${projectId}/repos/${v.repoId}`, { accessMethod: v.accessMethod }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** PR-only review on or off for one repository (owner only). */
export function useSetRepoPrOnly(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; prOnly: boolean }) =>
      patch(`/projects/${projectId}/repos/${v.repoId}`, { prOnly: v.prOnly }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** "Sign off commits (DCO)" override of one repository: true, false, or null to inherit the project value. */
export function useSetRepoSignOff(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; signOff: boolean | null }) =>
      patch(`/projects/${projectId}/repos/${v.repoId}`, { signOff: v.signOff }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', projectId] });
      qc.invalidateQueries({ queryKey: ['commit-as', projectId] });
    },
  });
}

/**
 * SSH on a host (Git hosts section): the workstation prepares a key, records the access default or checks that SSH
 * works. The answer is its next report, so the Workstations list is refreshed a few times.
 */
export function useGitSsh() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { workstationId: string } & GitSshPayload) => {
      const { workstationId, ...body } = v;
      return post(`/workstations/${workstationId}/git/ssh`, body);
    },
    onSuccess: () => {
      for (const ms of [1500, 4000, 8000, 15000])
        setTimeout(() => qc.invalidateQueries({ queryKey: ['workstations'] }), ms);
    },
  });
}

/** The owner replaces the component version rules of a repository (`[]` clears them). */
export function useSetRepoComponentRules(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; rules: ComponentRule[] }) =>
      patch(`/projects/${projectId}/repos/${v.repoId}`, { componentRules: v.rules }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** The owner names the release (tag message and title); null or empty: the project name. */
export function useSetRepoReleaseName(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; releaseName: string | null }) =>
      patch(`/projects/${projectId}/repos/${v.repoId}`, { releaseName: v.releaseName }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** "Prepare release" and "Refresh" on a Ship release item: a workstation reads the repository again (read-only). */
export function usePrepareRelease(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (repoId: string) => post(`/projects/${projectId}/repos/${repoId}/release-proposal`, {}),
    onSuccess: () => {
      // The workstation answers within a moment; refresh a few times.
      for (const ms of [1000, 3000, 8000]) {
        setTimeout(() => qc.invalidateQueries({ queryKey: ['desk'] }), ms);
        setTimeout(() => qc.invalidateQueries({ queryKey: ['project', projectId] }), ms);
      }
    },
  });
}

/**
 * GitHub (GWP-247): where the team may work and the default owner, changed on the workstation that holds the sign-in.
 * The answer is its next report, so the Workstations list is refreshed a few times.
 */
export function useSetGitHubAccess() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { workstationId: string } & GitHubAccessPayload): Promise<GitHubAccessRequestDto> => {
      const { workstationId, ...body } = v;
      return post<GitHubAccessRequestDto>(`/workstations/${workstationId}/github-access`, body);
    },
    onSuccess: () => {
      for (const ms of [1500, 4000, 8000])
        setTimeout(() => qc.invalidateQueries({ queryKey: ['workstations'] }), ms);
    },
  });
}
