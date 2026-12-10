import type { BlogPost } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const postMock = vi.fn();
vi.mock('../api/client.ts', async (orig) => ({
  ...(await orig<typeof import('../api/client.ts')>()),
  post: (...a: unknown[]) => postMock(...a),
}));

const { compositionPending, useRetryComposition } = await import('../api/queries/blog.ts');

const ID = '11111111-1111-4111-8111-111111111111';
const withState = (state: NonNullable<BlogPost['composition']>['state']) =>
  ({ id: ID, composition: { state, error: null, retryAt: null } }) as BlogPost;

describe('compositionPending', () => {
  it('is true only while the branded picture is queued or being made', () => {
    expect(compositionPending(withState('queued'))).toBe(true);
    expect(compositionPending(withState('running'))).toBe(true);
    expect(compositionPending(withState('failed'))).toBe(false);
    expect(compositionPending(withState('composed'))).toBe(false);
    expect(compositionPending(withState('none'))).toBe(false);
    expect(compositionPending({ id: ID, composedPending: true } as BlogPost)).toBe(false);
    expect(compositionPending(undefined)).toBe(false);
  });
});

describe('useRetryComposition', () => {
  let qc: QueryClient;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    postMock.mockReset();
  });

  it('posts to the retry route and puts the answered post (queued) in the post query', async () => {
    qc.setQueryData(['platform', 'blog', 'post', ID], withState('failed'));
    postMock.mockResolvedValue(withState('queued'));
    const { result } = renderHook(() => useRetryComposition(ID), { wrapper });
    await act(() => result.current.mutateAsync());
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0]?.[0]).toBe(`/platform/blog/posts/${ID}/cover/compose/retry`);
    expect(qc.getQueryData<BlogPost>(['platform', 'blog', 'post', ID])?.composition?.state).toBe('queued');
  });

  it('on a refusal (nothing to compose) reads the post again', async () => {
    qc.setQueryData(['platform', 'blog', 'post', ID], withState('failed'));
    postMock.mockRejectedValue(new Error('nothing_to_compose'));
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useRetryComposition(ID), { wrapper });
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(spy).toHaveBeenCalledWith({ queryKey: ['platform', 'blog', 'post', ID] });
  });
});
