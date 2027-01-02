import {
  type ExtendRunRequest,
  type IntegrationTestsResponse,
  IntegrationTestsResponseSchema,
  IntegrationTestsSchema,
  isLiveRunState,
  type RestartRunRequest,
  type RunEnvironmentDto,
  RunEnvironmentResponseSchema,
  RunEnvironmentsResponseSchema,
  type RunSettingsResponse,
  RunSettingsResponseSchema,
  type SetIntegrationTestsRequest,
  type SetRunSettingsRequest,
  type SetTargetSecretRequest,
  type StartRunRequest,
  type TargetSecretsResponse,
  TargetSecretsResponseSchema,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getActiveOrgId } from '../../lib/activeOrg.ts';
import { encryptForRunner } from '../../lib/runner-seal.ts';
import { get, post, put, qs } from '../client.ts';

export interface RunsFilter {
  projectId?: string;
  cardId?: string;
  workstationId?: string;
  /** Only environments that still run, plus failed ones nobody dismissed yet (default). */
  live?: boolean;
}

/**
 * Run environments (backlog #58). The server pushes `run.changed` over the socket when the runner reports; the poll is
 * the fallback while one is moving (starting, stopping) or has an expiry to show.
 */
export function useRuns(filter: RunsFilter, opts: { enabled?: boolean } = {}) {
  return useQuery({
    enabled: opts.enabled ?? true,
    queryKey: ['runs', filter],
    queryFn: async () =>
      (
        await get(
          `/runs${qs({
            projectId: filter.projectId,
            cardId: filter.cardId,
            workstationId: filter.workstationId,
            live: filter.live === false ? 'false' : undefined,
          })}`,
          RunEnvironmentsResponseSchema,
        )
      ).environments ?? [],
    refetchInterval: (q) => (q.state.data?.some((e) => isLiveRunState(e.state)) ? 10_000 : false),
  });
}

export function useRun(id: string | undefined) {
  return useQuery({
    enabled: !!id,
    queryKey: ['runs', 'one', id],
    queryFn: async () => (await get(`/runs/${id}`, RunEnvironmentResponseSchema)).environment,
    refetchInterval: (q) => (q.state.data && isLiveRunState(q.state.data.state) ? 10_000 : false),
  });
}

function useRunAction<V, R = unknown>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['runs'] }),
  });
}

export const useStartRun = () =>
  useRunAction(
    async (v: StartRunRequest) => (await post<{ environment: RunEnvironmentDto }>('/runs', v)).environment,
  );
export const useStopRun = () => useRunAction((id: string) => post(`/runs/${id}/stop`, {}));

/** An open panel keeps a manual environment alive (its idle deadline moves; never past the longest run). */
export const useTouchRun = () => useRunAction((id: string) => post(`/runs/${id}/touch`, {}));

/**
 * The panel of a try was closed: the try stops. `keepalive` so it also goes out while the page unloads (sendBeacon
 * cannot send the organization header).
 */
export function closeRunPanel(id: string): void {
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
  const org = getActiveOrgId();
  if (org) headers['x-aom-org'] = org;
  try {
    void fetch(`/api/runs/${id}/panel-closed`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: '{}',
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // best effort: the idle timeout stops it anyway
  }
}
export const useExtendRun = () =>
  useRunAction((v: { id: string } & ExtendRunRequest) =>
    post(`/runs/${v.id}/extend`, v.hours ? { hours: v.hours } : {}),
  );

/** Restart (same commit) or Update & restart (`update`): also revives a manual environment stopped less than a day ago. */
export const useRestartRun = () =>
  useRunAction((v: { id: string } & RestartRunRequest) =>
    post(`/runs/${v.id}/restart`, v.update ? { update: true } : {}),
  );

/** "Try again" on a failed environment: the same repositories, branches and services, started anew. */
export const useRetryRun = () =>
  useRunAction(
    async (id: string) =>
      (await post<{ environment: RunEnvironmentDto }>(`/runs/${id}/retry`, {})).environment,
  );
/** "Dismiss": the failed environment leaves the board, the card and the Workstations page. */
export const useDismissRun = () => useRunAction((id: string) => post(`/runs/${id}/dismiss`, {}));
/** "Dismiss" on a group of tries: every ended try of the group leaves the lists at once (never a live one). */
export const useDismissRuns = () =>
  useRunAction((ids: string[]) => post<{ ids: string[] }>('/runs/dismiss', { ids }));

export function useRunSettings(projectId: string | undefined) {
  return useQuery({
    enabled: !!projectId,
    queryKey: ['run-settings', projectId],
    queryFn: async (): Promise<RunSettingsResponse> => {
      const d = await get<Partial<RunSettingsResponse>>(
        `/projects/${projectId}/run-settings`,
        RunSettingsResponseSchema,
      );
      // tolerate an older server that does not answer yet
      return {
        runInstructions: d.runInstructions ?? '',
        repos: d.repos ?? [],
        settings: {
          ttlHours: d.settings?.ttlHours ?? 8,
          idleMinutes: d.settings?.idleMinutes ?? 30,
          allowDocker: d.settings?.allowDocker ?? false,
          services: d.settings?.services ?? [],
          buildGuides: d.settings?.buildGuides ?? [],
        },
        plans: d.plans ?? [],
      };
    },
  });
}

export function useSaveRunSettings(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: SetRunSettingsRequest) =>
      put<RunSettingsResponse>(`/projects/${projectId}/run-settings`, v, RunSettingsResponseSchema),
    onSuccess: (data) => {
      qc.setQueryData(['run-settings', projectId], data);
      qc.invalidateQueries({ queryKey: ['project', projectId] });
    },
  });
}

/** The project's integration test setting (backlog #59): mode, suites, how long a failed environment is kept. */
export function useIntegrationTests(projectId: string | undefined) {
  return useQuery({
    enabled: !!projectId,
    queryKey: ['integration-tests', projectId],
    queryFn: async (): Promise<IntegrationTestsResponse> => {
      const d = await get<Partial<IntegrationTestsResponse>>(
        `/projects/${projectId}/integration-tests`,
        IntegrationTestsResponseSchema,
      );
      // tolerate an older server that does not answer yet
      return {
        settings: IntegrationTestsSchema.parse(d.settings ?? {}),
        repos: d.repos ?? [],
        targets: d.targets ?? [],
        canProvision: d.canProvision ?? false,
        canRunChecks: d.canRunChecks ?? true,
      };
    },
  });
}

export function useSaveIntegrationTests(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: SetIntegrationTestsRequest) =>
      put<IntegrationTestsResponse>(
        `/projects/${projectId}/integration-tests`,
        v,
        IntegrationTestsResponseSchema,
      ),
    onSuccess: (data) => {
      qc.setQueryData(['integration-tests', projectId], data);
      qc.invalidateQueries({ queryKey: ['project', projectId] });
    },
  });
}

export function useConfirmSuite(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { name: string; confirmed: boolean }) =>
      post<IntegrationTestsResponse>(
        `/projects/${projectId}/integration-tests/suites/${encodeURIComponent(v.name)}/confirm`,
        { confirmed: v.confirmed },
        IntegrationTestsResponseSchema,
      ),
    onSuccess: (data) => qc.setQueryData(['integration-tests', projectId], data),
  });
}

/** Which of my workstations hold which test accounts of the project's deploy targets (names and time, never values). */
export function useTargetSecrets(projectId: string | undefined) {
  return useQuery({
    enabled: !!projectId,
    queryKey: ['target-secrets', projectId],
    queryFn: async (): Promise<TargetSecretsResponse> => {
      const d = await get<Partial<TargetSecretsResponse>>(
        `/projects/${projectId}/target-secrets`,
        TargetSecretsResponseSchema,
      );
      return { secrets: d.secrets ?? [] };
    },
  });
}

/**
 * Sets one test account of a deploy target on one of my workstations: fetches the runner's public key, encrypts the value in
 * the browser (RSA-OAEP, the same way as the sudo password) and sends only the ciphertext.
 */
export function useSetTargetSecret(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { workstationId: string; targetId: string; name: string; value: string }) => {
      const key = await get<{ keyId: string; publicKey: string }>(
        `/workstations/${v.workstationId}/sudo-key`,
      );
      const body: SetTargetSecretRequest = {
        targetId: v.targetId,
        name: v.name,
        keyId: key.keyId,
        ciphertext: await encryptForRunner(key.publicKey, v.value),
      };
      return put(`/workstations/${v.workstationId}/target-secrets`, body);
    },
    onSuccess: () =>
      setTimeout(() => qc.invalidateQueries({ queryKey: ['target-secrets', projectId] }), 2000),
  });
}
