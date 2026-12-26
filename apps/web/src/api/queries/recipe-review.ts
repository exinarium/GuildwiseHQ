import type { RecipeFilesStatusDto } from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { get, post } from '../client.ts';
import { deliveryKey } from './delivery.ts';
import { setupKey } from './deploy-setup.ts';
import { statusKey } from './environments.ts';

/**
 * A recipe written by hand on the Environments page: the text of its files, read by the computer that holds the project vault,
 * and its dry run. A new observed version starts a new read by itself; `refresh` asks again ("Load again").
 */
export function useRecipeFiles(projectId: string, observedHash: string | null) {
  const [round, setRound] = useState(0);
  const start = useQuery({
    enabled: !!observedHash,
    queryKey: ['recipe-files-start', projectId, observedHash ?? '', round],
    queryFn: () =>
      post<{ commandId: string; hash: string }>(`/projects/${projectId}/delivery/recipe/files`, {}),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const commandId = start.data?.commandId;
  const result = useQuery({
    enabled: !!observedHash && !!commandId,
    queryKey: ['recipe-files', projectId, commandId ?? ''],
    queryFn: () => get<RecipeFilesStatusDto>(`/projects/${projectId}/delivery/recipe/files/${commandId}`),
    refetchInterval: (q) =>
      q.state.data?.status === 'pending' && q.state.dataUpdateCount < 40 ? 1500 : false,
  });
  return {
    loading: start.isLoading || (!!commandId && (result.isLoading || result.data?.status === 'pending')),
    error: start.error ?? result.error ?? null,
    data: result.data ?? null,
    refresh: () => setRound((r) => r + 1),
  };
}
export type RecipeFilesState = ReturnType<typeof useRecipeFiles>;

/** Dry run one environment of the version the Owner looked at (the server refuses another version). */
export function useRecipeDryRun(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { env: string; hash: string }) =>
      post<{ message: string; runs: Array<{ status: string; refusal?: string; detail?: string }> }>(
        `/projects/${projectId}/delivery/recipe/dry-run`,
        v,
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: setupKey(projectId) });
      void qc.invalidateQueries({ queryKey: statusKey(projectId) });
      void qc.invalidateQueries({ queryKey: deliveryKey(projectId) });
    },
  });
}
