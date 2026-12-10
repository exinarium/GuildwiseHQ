import {
  type ApiKey,
  ApiKeyAuditRowSchema,
  ApiKeySchema,
  type BlogImageUploaded,
  BlogImageUploadedSchema,
  type BlogOriginKind,
  type BlogPost,
  BlogPostSchema,
  type BlogSettings,
  BlogSettingsSchema,
  type BlogTopicList,
  BlogTopicListSchema,
  type BlogWriter,
  BlogWriterRunResultSchema,
  BlogWriterSchema,
  CoverBriefSuggestionSchema,
  type CreateApiKeyRequestSchema,
  type CreateBlogTopicRequest,
  CreatedApiKeySchema,
  DigestPreferenceSchema,
  type ManualPostRequest,
  type PatchBlogSettingsRequestSchema,
  type PatchBlogWriterRequest,
  PlatformBlogListSchema,
  PublicBlogListSchema,
  PublicBlogPostFullSchema,
  ReleaseListSchema,
  SocialChannelSchema,
  SocialPostSchema,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { del, get, patch, post, put, qs, upload } from '../client.ts';
import { COVER_POLL_MS } from './cover.ts';

// ---- Help > Blog (any signed-in person)

export function usePublishedPosts(q?: string) {
  return useQuery({
    queryKey: ['blog', 'posts', q ?? ''],
    queryFn: () => get(`/blog/posts${qs({ q: q || undefined, limit: 50 })}`, PublicBlogListSchema),
  });
}

export function usePublishedPost(slug: string | undefined) {
  return useQuery({
    queryKey: ['blog', 'post', slug],
    enabled: !!slug,
    queryFn: () => get(`/blog/posts/${slug}`, PublicBlogPostFullSchema),
  });
}

// ---- the digest preference (Settings)

export function useDigestPreference() {
  return useQuery({
    queryKey: ['me', 'blog-digest'],
    queryFn: () => get('/me/blog-digest', DigestPreferenceSchema),
  });
}

export function useSetDigestPreference() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (optedIn: boolean) => put('/me/blog-digest', { optedIn }, DigestPreferenceSchema),
    onSuccess: (data) => qc.setQueryData(['me', 'blog-digest'], data),
  });
}

// ---- platform: posts, settings, keys, social

const SocialSchema = z.object({
  channels: z.array(SocialChannelSchema),
  failedShares: z.number().int(),
  channelsNeedingReconnect: z.array(z.string()),
});
const PlatformBlogSchema = PlatformBlogListSchema.extend({ social: SocialSchema });
export type PlatformBlog = z.infer<typeof PlatformBlogSchema>;

export function usePlatformBlog(status?: string, origin?: BlogOriginKind) {
  return useQuery({
    queryKey: ['platform', 'blog', 'list', status ?? '', origin ?? ''],
    queryFn: () => get(`/platform/blog${qs({ status, origin })}`, PlatformBlogSchema),
    refetchInterval: 30_000,
  });
}

const SummarySchema = z.object({
  pending: z.number().int(),
  /** Release posts waiting for approval. */
  pendingReleases: z.number().int().default(0),
  /** Videos waiting for approval. */
  pendingVideos: z.number().int().default(0),
  enabled: z.boolean(),
});
export function useBlogSummary() {
  return useQuery({
    queryKey: ['platform', 'blog', 'summary'],
    queryFn: () => get('/platform/blog/summary', SummarySchema),
    refetchInterval: 60_000,
  });
}

/** Read the post again while its branded picture is queued or being made (never otherwise). */
export const compositionPending = (p?: BlogPost) =>
  p?.composition?.state === 'queued' || p?.composition?.state === 'running';

export function usePlatformPost(id: string | undefined) {
  return useQuery({
    queryKey: ['platform', 'blog', 'post', id],
    enabled: !!id,
    queryFn: () => get(`/platform/blog/posts/${id}`, BlogPostSchema),
    refetchInterval: (q) => (compositionPending(q.state.data) ? COVER_POLL_MS : false),
  });
}

/** "Try again" for the branded picture: the server forgets the backoff and answers the post (queued again). */
export const useRetryComposition = (id: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => post(`/platform/blog/posts/${id}/cover/compose/retry`, undefined, BlogPostSchema),
    onSuccess: (p) => {
      qc.setQueryData(['platform', 'blog', 'post', id], p);
      return qc.invalidateQueries({ queryKey: ['platform', 'blog'] });
    },
    // e.g. 409 nothing_to_compose: read the post again to show its real state
    onError: () => qc.invalidateQueries({ queryKey: ['platform', 'blog', 'post', id] }),
  });
};

function useBlogMutation<V, R = unknown>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['platform', 'blog'] }),
  });
}

export const useEditPost = (id: string) =>
  useBlogMutation((v: Partial<Omit<BlogPost, 'id'>>) =>
    patch(`/platform/blog/posts/${id}`, v, BlogPostSchema),
  );
/** An article a person writes in the authoring view (the writer's posts use `useEditPost`). */
export const useCreateManualPost = () =>
  useBlogMutation((v: ManualPostRequest) => post('/platform/blog/manual', v, BlogPostSchema));
export const useUpdateManualPost = (id: string) =>
  useBlogMutation((v: ManualPostRequest) => put(`/platform/blog/manual/${id}`, v, BlogPostSchema));
/** Uploads one image of the article; the answer carries the Markdown to put in the body. */
export const useUploadBlogImage = (postId: string) =>
  useBlogMutation(
    async (file: File): Promise<BlogImageUploaded> =>
      BlogImageUploadedSchema.parse(await upload(`/platform/blog/posts/${postId}/images`, file)),
  );
export const usePublishPost = (id: string) =>
  useBlogMutation(() => post(`/platform/blog/posts/${id}/publish`, undefined, BlogPostSchema));
export const useRejectPost = (id: string) =>
  useBlogMutation((reason: string) => post(`/platform/blog/posts/${id}/reject`, { reason }, BlogPostSchema));
export const useUnpublishPost = (id: string) =>
  useBlogMutation(() => post(`/platform/blog/posts/${id}/unpublish`, undefined, BlogPostSchema));
export const useSharePost = (id: string) =>
  useBlogMutation(() => post(`/platform/blog/posts/${id}/share`, undefined, BlogPostSchema));

export function usePatchBlogSettings() {
  return useBlogMutation((v: z.infer<typeof PatchBlogSettingsRequestSchema>) =>
    patch<BlogSettings>('/platform/blog/settings', v, BlogSettingsSchema),
  );
}

const DigestsSchema = z.object({
  digests: z.array(
    z.object({
      digestId: z.string(),
      state: z.string(),
      recipients: z.number(),
      posts: z.number(),
      createdAt: z.string(),
      note: z.string().nullable(),
    }),
  ),
});
export function useDigests() {
  return useQuery({
    queryKey: ['platform', 'blog', 'digests'],
    queryFn: () => get('/platform/blog/digests', DigestsSchema),
  });
}
export const useSendDigestTest = () =>
  useBlogMutation(() => post<{ sentTo: string; posts: number }>('/platform/blog/digests/test'));

export function useApiKeys() {
  return useQuery({
    queryKey: ['platform', 'blog', 'keys'],
    queryFn: async () => (await get('/platform/api-keys', z.object({ keys: z.array(ApiKeySchema) }))).keys,
  });
}
export function useApiKeyAudit() {
  return useQuery({
    queryKey: ['platform', 'blog', 'keys', 'audit'],
    queryFn: async () =>
      (await get('/platform/api-keys/audit', z.object({ requests: z.array(ApiKeyAuditRowSchema) }))).requests,
  });
}
export const useCreateApiKey = () =>
  useBlogMutation((v: z.input<typeof CreateApiKeyRequestSchema>) =>
    post('/platform/api-keys', v, CreatedApiKeySchema),
  );
export const useRevokeApiKey = () =>
  useBlogMutation((id: string) => post<{ keys: ApiKey[] }>(`/platform/api-keys/${id}/revoke`));

export const useConnectChannel = () =>
  useBlogMutation(
    (
      v: { network: string } & (
        | {
            accountId: string;
            accountName: string;
            accessToken: string;
            refreshToken?: string;
            expiresAt?: string | null;
          }
        | {
            apiKey: string;
            apiSecret: string;
            accessToken: string;
            accessSecret: string;
            accountName?: string;
          }
        | { handle: string; appPassword: string }
        | { refreshToken: string }
      ),
    ) => {
      const { network, ...body } = v;
      return put(`/platform/social/channels/${network}`, body);
    },
  );
export const useDisconnectChannel = () =>
  useBlogMutation((network: string) => del(`/platform/social/channels/${network}`));

// ---- release announcements (Platform > Blog > Releases)

export function useReleases() {
  return useQuery({
    queryKey: ['platform', 'blog', 'releases'],
    queryFn: () => get('/platform/social/releases', ReleaseListSchema),
    refetchInterval: 30_000,
  });
}
/** "Write by hand": starts a draft for a release with captions prefilled from the changelog. */
export const useCreateReleasePost = () =>
  useBlogMutation((version: string) =>
    post('/platform/social/posts', { kind: 'release', ref: version }, SocialPostSchema),
  );
export const useEditSocialPost = (id: string) =>
  useBlogMutation((v: { title?: string; summary?: string; captions?: unknown }) =>
    patch(`/platform/social/posts/${id}`, v, SocialPostSchema),
  );
export const useSocialPostAction = (id: string) =>
  useBlogMutation((v: { action: 'submit' | 'approve' | 'reject'; reason?: string }) =>
    post(
      `/platform/social/posts/${id}/${v.action}`,
      v.action === 'reject' ? { reason: v.reason } : undefined,
      SocialPostSchema,
    ),
  );

// ---- the server-side blog writer (platform job)

export function useBlogWriter() {
  return useQuery({
    queryKey: ['platform', 'blog', 'writer'],
    queryFn: () => get('/platform/blog/writer', BlogWriterSchema),
    refetchInterval: 20_000,
  });
}
/** The hosted writer's state, read once by the article editor for its budget line (no polling). */
export function useWriterBudget(enabled: boolean) {
  return useQuery({
    queryKey: ['platform', 'blog', 'writer'],
    enabled,
    queryFn: () => get('/platform/blog/writer', BlogWriterSchema),
    staleTime: 30_000,
    retry: false,
  });
}
/** "Suggest a picture": the hosted writer reads the saved article and answers with a brief (a few seconds). */
export function useSuggestCoverBrief(postId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => post('/platform/blog/writer/brief', { postId }, CoverBriefSuggestionSchema),
    onSettled: () => qc.invalidateQueries({ queryKey: ['platform', 'blog', 'writer'] }),
  });
}
export const usePatchBlogWriter = () =>
  useBlogMutation((v: PatchBlogWriterRequest) =>
    patch<BlogWriter>('/platform/blog/writer', v, BlogWriterSchema),
  );
/** Waits for the run (a minute or two) and answers with the run and the queued post. */
export const useWriteNow = () =>
  useBlogMutation(() => post('/platform/blog/writer/run', undefined, BlogWriterRunResultSchema));

// ---- the research-topic queue (Platform > Blog > Topics)

export function useBlogTopics() {
  return useQuery({
    queryKey: ['platform', 'blog', 'topics'],
    queryFn: () => get('/platform/blog/topics', BlogTopicListSchema),
    refetchInterval: 30_000,
  });
}
export const useAddBlogTopic = () =>
  useBlogMutation((v: CreateBlogTopicRequest) =>
    post<BlogTopicList & { status: 'queued' | 'duplicate'; topicId: string }>('/platform/blog/topics', v),
  );
export const useRejectBlogTopic = () =>
  useBlogMutation((v: { id: string; reason: string }) =>
    post<BlogTopicList>(`/platform/blog/topics/${v.id}/reject`, { reason: v.reason }, BlogTopicListSchema),
  );
export const useMoveBlogTopic = () =>
  useBlogMutation((id: string) =>
    post<BlogTopicList>(`/platform/blog/topics/${id}/move`, undefined, BlogTopicListSchema),
  );
