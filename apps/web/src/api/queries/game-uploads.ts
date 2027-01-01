import { type GameUploadDto, GameUploadDtoSchema } from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, post, upload } from '../client.ts';

/** The caller's web-game uploads (private to the uploader; nothing is created from them here). */

export const createGameUpload = () => post<GameUploadDto>('/uploads', {}, GameUploadDtoSchema);

/** One file into the upload; a file from a folder also sends its relative path. */
export const sendGameFile = (id: string, file: File, relPath?: string) =>
  upload<GameUploadDto>(
    `/uploads/${encodeURIComponent(id)}/files${relPath ? `?path=${encodeURIComponent(relPath)}` : ''}`,
    file,
  );

export function useGameUpload(id: string | null) {
  return useQuery({
    queryKey: ['game-upload', id],
    queryFn: () => get<GameUploadDto>(`/uploads/${encodeURIComponent(id ?? '')}`, GameUploadDtoSchema),
    enabled: !!id,
  });
}

export function useDeleteGameUpload() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => del(`/uploads/${encodeURIComponent(id)}`),
    onSuccess: (_r, id) => qc.removeQueries({ queryKey: ['game-upload', id] }),
  });
}
