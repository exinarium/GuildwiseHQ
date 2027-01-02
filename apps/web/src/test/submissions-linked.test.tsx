import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubmissionsList } from '../components/forms/SubmissionsList.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const FORM = ID(1);
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const sub = (n: number) => ({
  id: ID(100 + n),
  status: 'complete',
  formVersion: 1,
  reference: null,
  errorCode: null,
  createdAt: '2026-12-30T10:00:00.000Z',
  completedAt: null,
  stored: [],
  cleanup: null,
});

const urls: string[] = [];
const scroll = vi.fn();

beforeEach(() => {
  urls.length = 0;
  scroll.mockClear();
  Element.prototype.scrollIntoView = scroll;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      urls.push(url);
      return json({ submissions: [sub(1), sub(2), sub(3)], nextCursor: null });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const mount = (highlight?: string) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <SubmissionsList formId={FORM} highlight={highlight} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('the submission a link points at', () => {
  it('asks for it, scrolls to it once the list is there and marks it', async () => {
    mount(sub(3).id);
    await waitFor(() => expect(document.getElementById(`submission-${sub(3).id}`)).not.toBeNull());
    expect(urls).toEqual([`/api/forms/${FORM}/submissions?submission=${sub(3).id}`]);
    const row = document.getElementById(`submission-${sub(3).id}`) as HTMLElement;
    expect(row.getAttribute('data-linked')).toBe('true');
    expect(row.className).toContain('ring-brand');
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(document.getElementById(`submission-${sub(1).id}`)?.getAttribute('data-linked')).toBeNull();
  });

  it('marks and scrolls to nothing without a link', async () => {
    mount();
    await waitFor(() => expect(document.getElementById(`submission-${sub(1).id}`)).not.toBeNull());
    expect(urls).toEqual([`/api/forms/${FORM}/submissions`]);
    expect(scroll).not.toHaveBeenCalled();
    expect(screen.queryByText(/ring-brand/)).toBeNull();
  });
});
