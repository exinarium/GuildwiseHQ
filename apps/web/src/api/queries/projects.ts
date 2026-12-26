import {
  type AddRepoRequest,
  type CiComparisonReport,
  type ConvertPreview,
  ConvertPreviewSchema,
  type ConvertProjectRequest,
  type ConvertResult,
  type CreateProjectRequest,
  type LocalTestService,
  type PatchProjectRequest,
  type PostMergeRunsResponse,
  ProjectClaudeAccountsViewSchema,
  type ProjectDetailResponse,
  ProjectDetailResponseSchema,
  type ProjectDto,
  type ProjectImpact,
  ProjectImpactSchema,
  ProjectsResponseSchema,
  type PublicationDto,
  PublicationsResponseSchema,
  type RegressionScope,
  type RegressionScopeReport,
  type SetArchitectSettingsRequest,
  type SetClaudeAccountRequest,
  type SetPostMergeKnownFailuresRequest,
  type SetReviewSettingsRequest,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { del, get, patch, post, put } from '../client.ts';

/** Active projects: what every picker, the sidebar and the board redirect use. Archived ones never appear here. */
export function useProjects() {
  return useQuery({
    queryKey: ['projects'],
    queryFn: async () => (await get('/projects', ProjectsResponseSchema)).projects,
  });
}

/** Archived projects the user is a member of (the Projects page's Archived section). */
export function useArchivedProjects() {
  return useQuery({
    queryKey: ['projects', 'archived'],
    queryFn: async () => (await get('/projects?status=archived', ProjectsResponseSchema)).projects,
  });
}

/** What archiving the project would stop: shown in the archive confirmation. */
export function useProjectImpact(id: string, enabled: boolean) {
  return useQuery({
    queryKey: ['project', id, 'impact'],
    enabled,
    queryFn: () => get<ProjectImpact>(`/projects/${id}/impact`, ProjectImpactSchema),
  });
}

function invalidateAfterLifecycle(qc: ReturnType<typeof useQueryClient>, id: string) {
  qc.invalidateQueries({ queryKey: ['projects'] });
  qc.invalidateQueries({ queryKey: ['project', id] });
  for (const k of ['board', 'card', 'desk', 'schedules', 'agents']) qc.invalidateQueries({ queryKey: [k] });
}

export function useArchiveProject(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => post(`/projects/${id}/archive`, {}),
    onSuccess: () => invalidateAfterLifecycle(qc, id),
  });
}

export function useRestoreProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => post(`/projects/${id}/restore`, {}),
    onSuccess: (_d, id) => invalidateAfterLifecycle(qc, id),
  });
}

export function useDeleteProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; confirmKey: string }) =>
      post(`/projects/${v.id}/delete`, { confirmKey: v.confirmKey }),
    onSuccess: (_d, v) => {
      invalidateAfterLifecycle(qc, v.id);
      qc.removeQueries({ queryKey: ['project', v.id] });
    },
  });
}

export function useProject(id: string | undefined) {
  return useQuery({
    queryKey: ['project', id],
    enabled: !!id,
    queryFn: () => get<ProjectDetailResponse>(`/projects/${id}`, ProjectDetailResponseSchema),
    // While a DevOps engineer is cloning a repository or preparing the toolchain, watch it happen.
    refetchInterval: (query) => {
      const d = query.state.data;
      const busy =
        d?.repos?.some((r) => r.setup?.some((s) => s.state === 'cloning')) ||
        d?.environments?.some((e) => e.state === 'preparing');
      return busy ? 3000 : false;
    },
  });
}

/** Try again to put a repository on the project's workstations (clone it, or create it). */
export function useRetryRepoSetup(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (repoId: string) => post(`/projects/${projectId}/repos/${repoId}/setup`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** Check the development environment of the project on its workstations again. */
export function useCheckEnvironment(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => post(`/projects/${projectId}/environment/check`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** uat-runner-fixes-3: the first (empty) commit of an empty repository, made by the workstation that reported it. */
export function useCreateInitialCommit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { projectId: string; repoId: string; workstationId: string }) =>
      post(`/projects/${v.projectId}/repos/${v.repoId}/initial-commit`, { workstationId: v.workstationId }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['desk'] }),
  });
}

export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: Partial<CreateProjectRequest> & Pick<CreateProjectRequest, 'key' | 'name'>) =>
      post<{ project: ProjectDto }>('/projects', b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['projects'] }),
  });
}

/** The cached project list in the order `projectIds` names (the other organizations' projects stay after them). */
function reordered(list: ProjectDto[], projectIds: string[]): ProjectDto[] {
  const place = new Map(projectIds.map((id, i) => [id, i + 1]));
  const ranked = list
    .filter((p) => place.has(p.id))
    .sort((a, b) => (place.get(a.id) ?? 0) - (place.get(b.id) ?? 0))
    .map((p) => ({ ...p, rank: place.get(p.id) ?? p.rank }));
  return [...ranked, ...list.filter((p) => !place.has(p.id))];
}

/**
 * Orders the organization's active projects (Owner and Admins). The cached list is reordered at once, in the same tick
 * as the call (so a second key press or drop works on the new order, not the old one), and the saves run one after the
 * other (`scope`). A failure puts the order from before the burst back, and a refetch shows what the server has.
 */
export function useRankProjects() {
  const qc = useQueryClient();
  const before = useRef<ProjectDto[] | undefined>(undefined);
  const inFlight = useRef(0);
  const m = useMutation({
    scope: { id: 'project-ranking' },
    mutationFn: (projectIds: string[]) =>
      put<{ projects: ProjectDto[] }>('/projects/ranking', { projectIds }),
    onError: () => {
      if (before.current) qc.setQueryData(['projects'], before.current);
    },
    onSettled: () => {
      inFlight.current -= 1;
      if (inFlight.current <= 0) {
        before.current = undefined;
        return qc.invalidateQueries({ queryKey: ['projects'] });
      }
    },
  });
  /** Reorders the cached list now and saves; resolves when the save is done, rejects when it failed. */
  const rank = (projectIds: string[]): Promise<unknown> => {
    const current = qc.getQueryData<ProjectDto[]>(['projects']);
    if (current) {
      if (inFlight.current === 0) before.current = current;
      qc.setQueryData<ProjectDto[]>(['projects'], reordered(current, projectIds));
    }
    inFlight.current += 1;
    return m.mutateAsync(projectIds);
  };
  return { rank, isPending: m.isPending, error: m.error };
}

export function usePatchProject(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: PatchProjectRequest) => patch(`/projects/${id}`, b),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

export function useSetFullSuite(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => put(`/projects/${id}/full-suite`, { enabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

/** "What the regression runs": the whole scope is sent at once. */
export function useSetRegressionScope(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (scope: RegressionScope) =>
      put<ProjectDetailResponse>(`/projects/${id}/regression-scope`, { scope }),
    onSuccess: (detail) => {
      // the panel's stored scope is the server's value at once
      if (detail?.project) qc.setQueryData(['project', id], detail);
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

/** "Run the full unit suites after each merge" switch. */
export function useSetPostMergeUnits(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => put(`/projects/${id}/post-merge-units`, { enabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

/** "Test before the merge" (the merge check) switch; only the project owner may change it. */
export function useSetMergeCheck(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => put(`/projects/${id}/merge-check`, { enabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

/** Saves the project's known environment-only failures (never a bug card after a merge). */
export function useSetPostMergeKnownFailures(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (entries: SetPostMergeKnownFailuresRequest['entries']) =>
      put(`/projects/${id}/post-merge-known-failures`, { entries }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
    },
  });
}

/** The latest post-merge unit run per repository (refetched gently while one runs or waits). */
export function usePostMergeRuns(id: string) {
  return useQuery({
    queryKey: ['project', id, 'post-merge-runs'],
    queryFn: () => get<PostMergeRunsResponse>(`/projects/${id}/post-merge-runs`),
    refetchInterval: (q) => (q.state.data?.repos.some((r) => r.current) ? 30_000 : false),
  });
}

/** The regression loop switch: a failed regression run is redeployed and run again once its bugs are merged. */
export function useSetRegressionLoop(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => put(`/projects/${id}/regression-loop`, { enabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

/**
 * The project's Claude account setting and, per workstation that can serve it, how the project's account and the main
 * account stand (docs/design/claude-accounts.md). Refreshed while the panel is open: provisioning and sign-in take minutes.
 */
export function useClaudeAccount(id: string) {
  return useQuery({
    queryKey: ['claude-accounts', id],
    queryFn: () => get(`/projects/${id}/claude-accounts`, ProjectClaudeAccountsViewSchema),
    refetchInterval: 15_000,
  });
}

export function useSetClaudeAccount(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: SetClaudeAccountRequest) => put(`/projects/${id}/claude-account`, b),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
      qc.invalidateQueries({ queryKey: ['claude-accounts', id] });
    },
  });
}

/** lean team: when the owner approves a card after the review. */
export function useSetOwnerApproval(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (policy: 'large_or_high_risk' | 'always') =>
      put(`/projects/${id}/owner-approval`, { policy }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

/** Owner approval for high-risk cards (owner only; turning it off asks the owner to confirm it's them). */
export function useSetHighRiskApproval(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (required: boolean) => put(`/projects/${id}/high-risk-approval`, { required }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
      qc.invalidateQueries({ queryKey: ['card'] });
    },
  });
}

/** code v7: stop every card after the design for the owner's approval (default off). */
export function useSetDesignGate(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => put(`/projects/${id}/design-gate`, { on }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

/** One regression suite job as the owner sees it (`GET /projects/:id/suite-runs`). */
export interface SuiteRunView {
  id: string;
  cardId: string;
  cardRef: string;
  status: 'waiting' | 'running' | 'done' | 'timed_out' | 'not_run' | 'lost' | 'cancelled';
  verdict: 'passed' | 'failed' | 'incomplete' | 'no_suite' | null;
  commit: string | null;
  attempt: number;
  reason: string | null;
  /** What the failures were compared with in CI on the same commit (GWP-385). */
  ciComparison?: CiComparisonReport | null;
  progress: {
    phase?: string;
    batch?: { seq: number; of: number; targets: string[] };
    counts?: SuiteCountsView;
  } | null;
  summary: {
    wallMs: number;
    counts: SuiteCountsView;
    batches: Array<{
      seq: number;
      targets: string[];
      runsIn: 'sandbox' | 'docker';
      status: string;
      durationMs: number;
      reason: string | null;
    }>;
    notRun: Array<{ what: string; reason: string; tests: number }>;
    excluded?: Array<{ name: string; reason: string }>;
    /** What "What the regression runs" left out (absent from an older runner). */
    scopeReport?: RegressionScopeReport;
  } | null;
  queuedAt: string;
  finishedAt: string | null;
}
export interface SuiteCountsView {
  passed: number;
  failed: number;
  skipped: number;
  notRun: number;
  timedOut: number;
  total: number;
}

/** The latest regression suite jobs of the project: refetched while one waits or runs. */
export function useSuiteRuns(id: string) {
  return useQuery({
    queryKey: ['project', id, 'suite-runs'],
    queryFn: () => get<{ runs: SuiteRunView[] }>(`/projects/${id}/suite-runs`),
    refetchInterval: (q) =>
      q.state.data?.runs?.some((r) => r.status === 'waiting' || r.status === 'running') ? 15_000 : false,
  });
}

/** lean team: the manual full E2E suite run on the working branch (the automatic run after every merge is off). */
export function useRunFullSuite(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (repoId?: string) =>
      post<{ cardId: string; ref: string }>(`/projects/${id}/full-suite`, repoId ? { repoId } : {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['board'] });
      qc.invalidateQueries({ queryKey: ['project', id, 'suite-runs'] });
    },
  });
}

/** Lean Team v3 project policy: decisions stay at project scope; test without a test environment. */
export function useSetProjectPolicy(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { decisionsProjectOnly?: boolean; testWithoutEnvironment?: boolean }) =>
      put(`/projects/${id}/policy`, b),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

export function useSetManualQa(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => put(`/projects/${id}/manual-qa`, { enabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
      qc.invalidateQueries({ queryKey: ['board'] });
    },
  });
}

export function useSetTestServices(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (services: LocalTestService[]) => put(`/projects/${id}/test-services`, { services }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

export function useSetArchitectSettings(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: SetArchitectSettingsRequest) => put(`/projects/${id}/architect-settings`, b),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
      qc.invalidateQueries({ queryKey: ['board'] });
    },
  });
}

export function useSetMergePolicy(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (mergeLargeWithoutApproval: boolean) =>
      put(`/projects/${id}/merge-policy`, { mergeLargeWithoutApproval }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
      qc.invalidateQueries({ queryKey: ['desk'] });
      qc.invalidateQueries({ queryKey: ['card'] });
    },
  });
}

/** The owner sets the review settings (size budget, unit, path-to-risk map): the whole value, null = not set. */
export function useSetReviewSettings(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SetReviewSettingsRequest) => put(`/projects/${id}/review-settings`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

/** The owner picks the reference repositories (the whole list); the project's agents read them read-only. */
export function useSetReferenceRepos(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (list: {
      repoIds: string[];
      workstationRepos: Array<{ workstationId: string; localKey: string }>;
    }) => put(`/projects/${id}/reference-repos`, list),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', id] }),
  });
}

/** The optional cap on shifts running at once on a project (null removes it). */
export function useSetConcurrencyCap(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (cap: number | null) => put(`/projects/${id}/concurrency-cap`, { cap }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', id] });
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
}

export function useAddRepo(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: AddRepoRequest) => post(`/projects/${projectId}/repos`, b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

export function useRemoveRepo(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (repoId: string) => del(`/projects/${projectId}/repos/${repoId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
  });
}

/** The owner confirms or changes a repository's working branch. */
export function useSetWorkingBranch(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; branch: string }) =>
      put(`/projects/${projectId}/repos/${v.repoId}/working-branch`, { branch: v.branch }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['project', projectId] });
      qc.invalidateQueries({ queryKey: ['desk'] });
    },
  });
}

/** What converting to `toWorkflowKey` would do (the open cards that need a decision, the repositories needed). */
export function useConvertPreview(projectId: string, toWorkflowKey: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['project', projectId, 'convert-preview', toWorkflowKey],
    enabled: enabled && !!toWorkflowKey,
    queryFn: () =>
      get<ConvertPreview>(
        `/projects/${projectId}/convert-preview?toWorkflowKey=${encodeURIComponent(toWorkflowKey ?? '')}`,
        ConvertPreviewSchema,
      ),
  });
}

/** Converts the project (Owner and Admins). The board, desk and project queries all change with it. */
export function useConvertProject(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: ConvertProjectRequest) => post<ConvertResult>(`/projects/${projectId}/convert`, b),
    onSuccess: () => {
      for (const k of ['projects', 'project', 'board', 'desk', 'card', 'phases', 'workflows'])
        qc.invalidateQueries({ queryKey: [k] });
    },
  });
}

/** Cancels a conversion that waits for its new repositories. */
export function useCancelConversion(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => del(`/projects/${projectId}/convert`),
    onSuccess: () => {
      for (const k of ['projects', 'project', 'desk']) qc.invalidateQueries({ queryKey: [k] });
    },
  });
}

/** The published research notes of a project, newest first (the Research tab). */
export function useProjectPublications(projectId: string | undefined) {
  return useQuery({
    queryKey: ['publications', projectId],
    enabled: !!projectId,
    queryFn: async (): Promise<PublicationDto[]> =>
      (await get(`/research/publications?projectId=${projectId}`, PublicationsResponseSchema)).publications,
  });
}

/** Pauses the project by hand (organization Owner and Admins; the server enforces it). Idempotent. */
export function usePauseProject(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (reason: string) =>
      post(`/projects/${id}/pause`, reason.trim() ? { reason: reason.trim() } : {}),
    onSuccess: () => invalidateAfterLifecycle(qc, id),
  });
}

/** Lifts the manual pause; queued work continues where it left off. */
export function useResumeProject(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => post(`/projects/${id}/resume`, {}),
    onSuccess: () => invalidateAfterLifecycle(qc, id),
  });
}

/** "Connect GitHub" on code kept on a computer: push the whole history to GitHub and switch the project over. */
export function useMoveRepoToHost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { projectId: string; repoId: string; name?: string }) =>
      post(`/projects/${v.projectId}/repos/${v.repoId}/move-to-host`, {
        provider: 'github',
        visibility: 'private',
        ...(v.name ? { name: v.name } : {}),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['project'] }),
  });
}
