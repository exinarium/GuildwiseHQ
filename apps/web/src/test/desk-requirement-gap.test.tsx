import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { DeskItem } from '../pages/Desk.tsx';

// A required item the card would finish without: the owner finishes anyway or keeps the card open.
afterEach(() => vi.unstubAllGlobals());

const item = (): DeskItemDto =>
  ({
    id: '0192f3a0-0000-7000-8000-000000000077',
    kind: 'approval',
    subkind: 'requirement_gap',
    status: 'open',
    routedTo: 'manager',
    title: 'GWP-1 would finish without: pin the digests. Finish anyway, or keep it open?',
    body: '- [requirement] pin the digests: not met, no approved values.',
    doing: null,
    options: [],
    recommendation: null,
    blocking: false,
    pinned: true,
    urgent: false,
    affectedCardIds: [],
    affectedCount: 0,
    askedBy: { kind: 'system' },
    card: null,
    projectId: null,
    data: { gapListKey: 'abcdef0123456789abcdef01' },
    dedupEntries: [],
    answer: null,
    answerOption: null,
    answeredAt: null,
    answeredByName: null,
    decisionPolicy: 'owner_only',
    canAnswer: true,
    createdAt: '2026-10-24T10:00:00.000Z',
  }) as unknown as DeskItemDto;

function renderItem() {
  const calls: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({}), { status: 200 });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <DeskItem item={item()} bare />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return calls;
}

describe('the requirement gap on the desk', () => {
  it('offers Keep it open, with no Dismiss, and sends the rejection', async () => {
    const user = userEvent.setup();
    const calls = renderItem();
    expect(screen.getByText(/pin the digests: not met/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /dismiss/i })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Keep it open' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.includes('/resolve'))?.body).toEqual({ resolution: 'rejected' }),
    );
  });

  it('shows which named test the test service cannot run, and the run of one that ran', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );
    const gap = {
      ...item(),
      body: [
        '- [acceptance criterion] Login works: not met, e2e/login.spec.ts (the test service cannot run this: no confirmed unit suite runs this file) was not run',
        '- [requirement] Queue order kept: not met, no proof (tests: apps/runner/test/store.test.ts (T-000000aa: FAILED in the test service))',
      ].join('\n'),
    } as DeskItemDto;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <MemoryRouter>
            <DeskItem item={gap} bare />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText(/e2e\/login\.spec\.ts \(the test service cannot run this: /)).toBeInTheDocument();
    expect(screen.getByText(/T-000000aa: FAILED in the test service/)).toBeInTheDocument();
  });

  it('a refusal because the gap list changed shows the reason and refetches the Desk', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: { code: 'gap_list_changed', message: 'the gap list changed since it was checked' },
            }),
            { status: 409 },
          ),
      ),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter>
            <DeskItem item={item()} bare />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    await user.click(screen.getByTestId('desk-approve'));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['desk'] }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['card'] });
    expect((await screen.findAllByText(/the gap list changed/)).length).toBeGreaterThan(0);
  });

  it('finishes anyway with one click', async () => {
    const user = userEvent.setup();
    const calls = renderItem();
    expect(screen.getByTestId('desk-approve')).toHaveTextContent('Finish anyway');
    await user.click(screen.getByTestId('desk-approve'));
    await waitFor(() =>
      expect(calls.find((c) => c.url.includes('/resolve'))?.body).toEqual({
        resolution: 'approved',
        gapListKey: 'abcdef0123456789abcdef01',
      }),
    );
  });
});

describe('Ada recommends on a requirement gap', () => {
  const annotated = (over: Record<string, unknown> = {}): DeskItemDto =>
    ({
      ...item(),
      ceo: {
        actionId: '0192f3a0-0000-7000-8000-0000000000aa',
        agentName: 'Ada',
        reason: 'Only a wording nit is left.',
        confidence: 0.8,
        undoable: false,
        recommendation: {
          actionId: '0192f3a0-0000-7000-8000-0000000000aa',
          option: null,
          text: 'Finish anyway',
          reason: 'Only a wording nit is left.',
          confidence: 0.8,
          choice: 'approved',
        },
      },
      ...over,
    }) as unknown as DeskItemDto;

  function renderWith(it: DeskItemDto) {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <MemoryRouter>
            <DeskItem item={it} bare />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    return calls;
  }

  it('shows the recommendation, her reason and the one-tap button next to the normal buttons', async () => {
    const user = userEvent.setup();
    const calls = renderWith(annotated());
    expect(screen.getByTestId('ceo-recommendation')).toHaveTextContent('Ada recommends: Finish anyway');
    expect(screen.getByTestId('ceo-recommendation')).toHaveTextContent('Only a wording nit is left.');
    expect(screen.getByTestId('desk-approve')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep it open' })).toBeInTheDocument();
    await user.click(screen.getByTestId('desk-go-with-ada'));
    await waitFor(() =>
      expect(calls.find((c) => c.url.includes('/resolve'))?.body).toEqual({
        resolution: 'approved',
        gapListKey: 'abcdef0123456789abcdef01',
      }),
    );
  });

  it('sends the rejection when Ada recommends keeping it open', async () => {
    const user = userEvent.setup();
    const base = annotated();
    const calls = renderWith({
      ...base,
      ceo: {
        ...base.ceo!,
        recommendation: { ...base.ceo!.recommendation!, text: 'Keep it open', choice: 'rejected' },
      },
    } as DeskItemDto);
    await user.click(screen.getByTestId('desk-go-with-ada'));
    await waitFor(() =>
      expect(calls.find((c) => c.url.includes('/resolve'))?.body).toEqual({ resolution: 'rejected' }),
    );
    expect(await screen.findByText('Kept open: back to Build')).toBeInTheDocument();
  });

  it('says what the normal Reject says when Ada recommends rejecting a large merge', async () => {
    const user = userEvent.setup();
    const base = annotated();
    const calls = renderWith({
      ...base,
      subkind: 'large_merge',
      title: 'Merge GWP-1: 40 files',
      ceo: {
        ...base.ceo!,
        recommendation: { ...base.ceo!.recommendation!, text: 'Reject', choice: 'rejected' },
      },
    } as DeskItemDto);
    await user.click(screen.getByTestId('desk-go-with-ada'));
    await waitFor(() =>
      expect(calls.find((c) => c.url.includes('/resolve'))?.body).toEqual({ resolution: 'rejected' }),
    );
    expect(await screen.findByText('Rejected')).toBeInTheDocument();
    expect(screen.queryByText('Kept open: back to Build')).toBeNull();
  });

  it('hides the button without a recommendation, with an unmapped one, or without authority', () => {
    const base = annotated();
    for (const it of [
      item(),
      {
        ...base,
        ceo: {
          ...base.ceo!,
          recommendation: { ...base.ceo!.recommendation!, text: "Don't finish anyway", choice: null },
        },
      },
      { ...base, canAnswer: false },
    ] as DeskItemDto[]) {
      const { unmount } = render(
        <QueryClientProvider client={new QueryClient()}>
          <ToastProvider>
            <MemoryRouter>
              <DeskItem item={it} bare />
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
      expect(screen.queryByTestId('desk-go-with-ada')).toBeNull();
      unmount();
    }
  });
});
