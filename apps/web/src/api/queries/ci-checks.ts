import type {
  CiChecksDto,
  CiDefinition,
  CiImportedFrom,
  CiImportProposalDto,
  CiImportSource,
  SaveCiDefinitionResponse,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, post, put } from '../client.ts';

/** CI checks per repository (the Environments page): kept in the project vault, approved by the Owner per file. */
export const ciChecksKey = (projectId: string) => ['ci-checks', projectId] as const;

export function useCiChecks(projectId: string) {
  return useQuery({
    queryKey: ciChecksKey(projectId),
    queryFn: () => get<CiChecksDto>(`/projects/${projectId}/ci-checks`),
    retry: false,
    // a save is on its way to the vault: look again until the workstation answers
    refetchInterval: (q) => (q.state.data?.repos.some((r) => r.pendingWrite) ? 3000 : false),
  });
}

function useCiMutation<V, R>(projectId: string, fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ciChecksKey(projectId) }),
  });
}

export const useSaveCiDefinition = (projectId: string) =>
  useCiMutation(
    projectId,
    (v: {
      repoId: string;
      definition: CiDefinition;
      baseSha256: string | null;
      importedFrom?: CiImportedFrom;
    }) =>
      put<SaveCiDefinitionResponse>(`/projects/${projectId}/ci-checks/${v.repoId}`, {
        definition: v.definition,
        baseSha256: v.baseSha256,
        ...(v.importedFrom ? { importedFrom: v.importedFrom } : {}),
      }),
  );

/** A proposal from the repository's own CI. Nothing is stored, so the CI checks are not reloaded. */
export const useImportCi = (projectId: string) =>
  useMutation({
    mutationFn: (v: { repoId: string; source: CiImportSource }) =>
      post<CiImportProposalDto>(`/projects/${projectId}/ci-checks/${v.repoId}/import`, { source: v.source }),
  });

export const useRemoveCiDefinition = (projectId: string) =>
  useCiMutation(projectId, (v: { repoId: string; baseSha256: string | null }) =>
    del<{ commandId: string }>(
      `/projects/${projectId}/ci-checks/${v.repoId}${v.baseSha256 ? `?baseSha256=${v.baseSha256}` : ''}`,
    ),
  );

export const useApproveCiDefinition = (projectId: string) =>
  useCiMutation(projectId, (v: { repoId: string; sha256: string | null }) =>
    post<CiChecksDto>(`/projects/${projectId}/ci-checks/${v.repoId}/approve`, { sha256: v.sha256 }),
  );

export const useSetCiSecretGrant = (projectId: string) =>
  useCiMutation(projectId, (v: { repoId: string; job: string; secret: string; granted: boolean }) =>
    post<CiChecksDto>(`/projects/${projectId}/ci-checks/${v.repoId}/grants`, {
      job: v.job,
      secret: v.secret,
      granted: v.granted,
    }),
  );

export const useInspectCi = (projectId: string) =>
  useCiMutation(projectId, () =>
    post<{ queued: boolean; reason?: string }>(`/projects/${projectId}/ci-checks/inspect`, {}),
  );
