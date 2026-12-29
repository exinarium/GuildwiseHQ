import type {
  ProbeRequest,
  PublishSetupRequest,
  SaveSetupDraftRequest,
  SetupPreviewDto,
  SetupScanRequest,
  SetupStateDto,
  VaultScriptsStatusDto,
} from '@aom/shared';
import { SETUP_GENERATOR } from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { get, post, put } from '../client.ts';

/**
 * The guided deploy setup (docs/design/deploy-run-ux-design.md sections 3.2 and 7.3): the state of the wizard (draft, what
 * `delivery/` holds, probes, reachability, a running scan), previews of the generated files and the publish. The server
 * pushes changes over the socket (`deploy-setup` is invalidated by project events); the poll covers a command in flight.
 */
export const setupKey = (projectId: string) => ['deploy-setup', projectId] as const;

export function useSetupState(projectId: string | undefined, waiting = false) {
  return useQuery({
    enabled: !!projectId,
    queryKey: setupKey(projectId ?? ''),
    queryFn: async (): Promise<SetupStateDto> => {
      const d = await get<Partial<SetupStateDto>>(`/projects/${projectId}/delivery/setup`);
      // tolerate an older server that does not answer yet
      return {
        canEdit: d.canEdit ?? false,
        canApprove: d.canApprove ?? false,
        ...(d.canRelease === undefined ? {} : { canRelease: d.canRelease }),
        draft: d.draft ?? null,
        current: d.current ?? {
          setup: null,
          handEdited: [],
          recipePresent: false,
          recipeStatus: null,
          observedHash: null,
          approvedHash: null,
          lint: [],
          dryRunOk: [],
          dryRunMissing: [],
          custom: false,
        },
        publish: d.publish ?? null,
        targets: d.targets ?? [],
        workstations: d.workstations ?? [],
        probes: d.probes ?? [],
        writeBlocked: d.writeBlocked ?? null,
        scan: d.scan ?? null,
        scanProblem: d.scanProblem ?? null,
        proposal: d.proposal ?? null,
        generator: d.generator ?? SETUP_GENERATOR,
        improvedAvailable: d.improvedAvailable ?? false,
        ...(d.deliveryMode ? { deliveryMode: d.deliveryMode } : {}),
        releasesPaused: d.releasesPaused ?? false,
        modeHistory: d.modeHistory ?? [],
      };
    },
    refetchInterval: (q) => setupPollMs(q.state.data, waiting),
    retry: false,
  });
}

/**
 * How often the setup state is read again: every 3 s while a save is on its way or a scan runs, every 10 s while the
 * computer holds the save for an approval (that can last hours), else not.
 */
export function setupPollMs(s: SetupStateDto | undefined, waiting = false): number | false {
  const pub = s?.publish;
  if (pub?.status === 'pending' && pub.wait?.state === 'held' && !s?.scan) return 10_000;
  return waiting || pub?.status === 'pending' || s?.scan ? 3000 : false;
}

function useSetupMutation<V, R>(projectId: string, fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: setupKey(projectId) });
      void qc.invalidateQueries({ queryKey: ['delivery', projectId] });
      void qc.invalidateQueries({ queryKey: ['places', projectId] });
      void qc.invalidateQueries({ queryKey: ['env-status', projectId] });
    },
  });
}

export const useSaveSetupDraft = (projectId: string) =>
  useSetupMutation(projectId, (v: SaveSetupDraftRequest) =>
    put<SetupStateDto>(`/projects/${projectId}/delivery/setup`, v),
  );

/** Compiles the setup on the server and answers with the files, the lint and Found / Will change / Will not touch. */
export const usePreviewSetup = (projectId: string) =>
  useMutation({
    mutationFn: (v: SaveSetupDraftRequest) =>
      post<SetupPreviewDto>(`/projects/${projectId}/delivery/setup/preview`, v),
  });

export const usePublishSetup = (projectId: string) =>
  useSetupMutation(projectId, (v: PublishSetupRequest) =>
    post<{ commandId: string; hash: string }>(`/projects/${projectId}/delivery/setup/publish`, v),
  );

/**
 * "Save again" after the computer refused the save or its approval ran out: the draft is checked once more and then
 * sent as a new save (a new command; the old one is superseded on the server). Files chosen for removal in the dialog
 * are not sent again: they are not part of the draft.
 */
export function useSaveAgain(projectId: string) {
  const preview = usePreviewSetup(projectId);
  const publish = usePublishSetup(projectId);
  return {
    isPending: preview.isPending || publish.isPending,
    error: preview.error ?? publish.error,
    run: async (setup: unknown, onlyEnv?: string) => {
      const checked = await preview.mutateAsync({ setup } as SaveSetupDraftRequest);
      if (!checked.ok || !checked.hash) return null;
      return publish.mutateAsync({
        setup,
        setupHash: checked.hash,
        ...(onlyEnv ? { onlyEnv } : {}),
      } as PublishSetupRequest);
    },
  };
}

/** "Try it without changing anything" for one environment of the saved version. */
export const useSetupDryRun = (projectId: string) =>
  useSetupMutation(projectId, (env: string) =>
    post<{ message: string; runs: Array<{ status: string; refusal?: string; detail?: string }> }>(
      `/projects/${projectId}/delivery/setup/dry-run`,
      { env },
    ),
  );

export const useUseDeployProposal = (projectId: string) =>
  useSetupMutation(projectId, (proposalId: string) =>
    post<SetupStateDto>(`/projects/${projectId}/delivery/setup/use-proposal`, { proposalId }),
  );

/** A read-only look at this computer's Docker, the servers it can reach, or one server. */
export const useProbe = (projectId: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: ProbeRequest) =>
      post<{ commandId: string; workstationId: string }>(`/projects/${projectId}/delivery/probe`, v),
    onSuccess: () => qc.invalidateQueries({ queryKey: setupKey(projectId) }),
  });
};

export const useStartDeployScan = (projectId: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: Omit<SetupScanRequest, 'area'>) =>
      post<{ requestId: string }>(`/projects/${projectId}/scan`, { area: 'deploy', ...v }),
    onSuccess: () => qc.invalidateQueries({ queryKey: setupKey(projectId) }),
  });
};

/**
 * The own deploy script picker: asks the computer that holds the project vault for its script files (with `path`, also
 * that file's content), then polls the answer every 1.5 s for up to a minute. `refresh` asks again ("Check again").
 */
export function useVaultScripts(projectId: string | undefined, path?: string) {
  const [round, setRound] = useState(0);
  const start = useQuery({
    enabled: !!projectId,
    queryKey: ['vault-scripts-start', projectId ?? '', path ?? '', round],
    queryFn: () =>
      post<{ commandId: string }>(
        `/projects/${projectId}/delivery/setup/vault-scripts`,
        path ? { path } : {},
      ),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const commandId = start.data?.commandId;
  const result = useQuery({
    enabled: !!projectId && !!commandId,
    queryKey: ['vault-scripts', projectId ?? '', commandId ?? ''],
    queryFn: () =>
      get<VaultScriptsStatusDto>(`/projects/${projectId}/delivery/setup/vault-scripts/${commandId}`),
    refetchInterval: (q) =>
      q.state.data?.status === 'pending' && q.state.dataUpdateCount < 40 ? 1500 : false,
  });
  return {
    loading: start.isLoading || (!!commandId && (result.isLoading || result.data?.status === 'pending')),
    error: start.error ?? result.error ?? null,
    status: result.data?.status ?? null,
    result: result.data?.result ?? null,
    refresh: () => setRound((r) => r + 1),
  };
}
