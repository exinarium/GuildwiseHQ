import { QueryClient, QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

// Regression for the shared setup (setup.ts): React Query work that a test leaves running must finish, and the caches must
// be cleared, before the next test starts. The two tests run in order (vitest's default within a file); the first leaves a
// mutation settling after it returns, the second checks that it had settled and that nothing is left in the caches.

let kept: QueryClient | undefined;
let called = false;
let settled = false;
let release: (() => void) | undefined;

function Probe() {
  const [done, setDone] = useState(false);
  const query = useQuery({ queryKey: ['probe'], queryFn: async () => 'ok' });
  const mutation = useMutation({
    mutationFn: () =>
      new Promise<void>((resolve) => {
        called = true;
        release = resolve;
      }),
  });
  return (
    <button
      type="button"
      onClick={() => {
        mutation
          .mutateAsync()
          .then(() => {
            settled = true;
            setDone(true);
          })
          .catch(() => undefined);
      }}
    >
      {done ? 'done' : 'save'} {query.data}
    </button>
  );
}

describe('shared test setup: React Query work left by a test', () => {
  it('leaves a mutation settling after the test returns', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    kept = client;
    render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(called).toBe(true));
    // Settle the mutation now and return without waiting for its continuation: the setup must let it finish.
    release?.();
  });

  it('finds the earlier mutation settled and the client caches empty', () => {
    expect(settled).toBe(true);
    expect(kept?.isMutating()).toBe(0);
    expect(kept?.getMutationCache().getAll()).toHaveLength(0);
    expect(kept?.getQueryCache().getAll()).toHaveLength(0);
  });
});
