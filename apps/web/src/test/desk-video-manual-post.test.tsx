import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { Desk } from '../pages/Desk.tsx';
import { deskItem, stubApi, U } from './ceo-fixtures.tsx';

const realMatchMedia = window.matchMedia;
beforeEach(() => {
  // a computer screen: with no target the first item opens
  window.matchMedia = ((query: string) => ({
    matches: /min-width:\s*(1024|768|640)px/.test(query),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  window.matchMedia = realMatchMedia;
  vi.unstubAllGlobals();
});

const DOWNLOAD = '/api/platform/video/posts/p1/shares/instagram/reels-copy.mp4';

const earlier = deskItem({
  id: U(1),
  title: 'An earlier question',
  attention: 'waiting',
  createdAt: '2026-10-01T10:00:00.000Z',
});
const refused = deskItem({
  id: U(2),
  kind: 'alert',
  subkind: 'video_manual_post',
  title: 'Instagram refused the video',
  attention: 'fyi',
  blocking: false,
  createdAt: '2026-10-02T10:00:00.000Z',
  data: { downloadPath: DOWNLOAD, postPath: '/platform/videos/p1' },
} as Partial<DeskItemDto>);

function show(path: string, items: DeskItemDto[]) {
  stubApi('owner', [
    [
      'GET /api/desk?',
      (c) => ({
        items: c.url.includes('status=closed') ? [] : items,
        counts: { open: items.length, waiting: 1, fyi: items.length - 1, blocking: 0, urgent: 0 },
      }),
    ],
  ]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/desk" element={<Desk />} />
            <Route path="/desk/:id" element={<Desk />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('the Desk: a refused Instagram video', () => {
  it('shows only the list row when another item is first in the order', async () => {
    show('/desk', [earlier, refused]);
    expect(await screen.findByTestId(`desk-item-${U(1)}`)).toBeInTheDocument();
    expect(screen.getByTestId(`desk-card-${U(2)}`)).toHaveTextContent('Instagram refused the video');
    expect(screen.queryByTestId('video-manual-post')).toBeNull();
  });

  it('opened by id, shows the Reels copy download pointing at data.downloadPath and the post link', async () => {
    show(`/desk/${U(2)}`, [earlier, refused]);
    const item = await screen.findByTestId(`desk-item-${U(2)}`);
    expect(within(item).getByRole('heading', { name: 'Instagram refused the video' })).toBeInTheDocument();
    const block = within(item).getByTestId('video-manual-post');
    const download = within(block).getByTestId('video-manual-download');
    expect(download).toHaveTextContent('Download the Reels copy');
    expect(download).toHaveAttribute('href', DOWNLOAD);
    expect(within(block).getByTestId('video-manual-open')).toHaveTextContent('Open the video post');
  });
});
