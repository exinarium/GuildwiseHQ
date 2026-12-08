import { type ArtDirection, type CoverState, CoverStateSchema } from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post, put } from '../client.ts';

/** The cover picker of a blog post (`blog`) or the thumbnail picker of a video post (`video`). */
export type CoverTarget = 'blog' | 'video';

const base = (target: CoverTarget, id: string) =>
  target === 'blog' ? `/platform/blog/posts/${id}/cover` : `/platform/video/posts/${id}/thumbnail`;
const coverKey = (target: CoverTarget, id: string) => ['platform', target, 'cover', id] as const;
const postKey = (target: CoverTarget, id: string) => ['platform', target, 'post', id] as const;

/** How often the state is read again while new pictures are being made (never when nothing is pending). */
export const COVER_POLL_MS = 3000;

export function useCoverState(target: CoverTarget, id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: coverKey(target, id ?? ''),
    enabled: !!id && enabled,
    queryFn: () => get(base(target, id as string), CoverStateSchema),
    refetchInterval: (q) => (q.state.data?.pending ? COVER_POLL_MS : false),
  });
}

function useCoverMutation<V>(target: CoverTarget, id: string, fn: (v: V) => Promise<CoverState>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (state) => {
      qc.setQueryData(coverKey(target, id), state);
      // the post's own query: its cover, its network pictures and its updatedAt
      return qc.invalidateQueries({ queryKey: postKey(target, id) });
    },
  });
}

export const useChooseCover = (target: CoverTarget, id: string) =>
  useCoverMutation(target, id, (assetKey: string) =>
    post(`${base(target, id)}/choose`, { assetKey }, CoverStateSchema),
  );

export const useRegenerateCover = (target: CoverTarget, id: string) =>
  useCoverMutation(target, id, (brief: Record<string, string> | undefined) =>
    post(`${base(target, id)}/regenerate`, brief ? { brief } : {}, CoverStateSchema),
  );

export const useStockCover = (target: CoverTarget, id: string) =>
  useCoverMutation(target, id, (key: string | undefined) =>
    post(`${base(target, id)}/stock`, target === 'blog' ? { key } : {}, CoverStateSchema),
  );

/** Keeps a suggested picture brief on a hand-written article; new cover pictures are queued from it. */
export const useSaveCoverBrief = (id: string) =>
  useCoverMutation('blog', id, (brief: ArtDirection) =>
    put(`/platform/blog/manual/${id}/cover-brief`, { brief }, CoverStateSchema),
  );
