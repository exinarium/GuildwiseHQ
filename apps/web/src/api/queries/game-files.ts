import {
  type GameFilesCompare,
  type GameFilesCompareRequest,
  GameFilesCompareSchema,
  type GameFilesConfirmRequest,
  type GameFilesConfirmResult,
  GameFilesConfirmResultSchema,
  type GameFilesDto,
  GameFilesDtoSchema,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post } from '../client.ts';

/** The file line of a project made from a web game: its versions, and adding files later. */

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/game-files`;

export function useGameFiles(projectId: string) {
  return useQuery({
    queryKey: ['game-files', projectId],
    queryFn: () => get<GameFilesDto>(base(projectId), GameFilesDtoSchema),
    // an answer that does not match the schema is logged and passed on as it is: never assume its lists
    refetchInterval: (q) => (q.state.data?.versions?.some((v) => v.state === 'adding') ? 15_000 : false),
  });
}

export const compareGameFiles = (projectId: string, body: GameFilesCompareRequest) =>
  post<GameFilesCompare>(`${base(projectId)}/compare`, body, GameFilesCompareSchema);

export function useConfirmGameFiles(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: GameFilesConfirmRequest) =>
      post<GameFilesConfirmResult>(base(projectId), body, GameFilesConfirmResultSchema),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['game-files', projectId] });
      void qc.invalidateQueries({ queryKey: ['board', projectId] });
    },
  });
}
