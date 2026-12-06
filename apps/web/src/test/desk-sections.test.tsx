import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { holdsText, markedReadText, splitByAttention } from '../lib/desk.ts';
import { Desk } from '../pages/Desk.tsx';
import { deskItem, stubApi, U } from './ceo-fixtures.tsx';

afterEach(() => vi.unstubAllGlobals());

const waiting = deskItem({
  id: U(1),
  kind: 'question',
  title: 'Which cache should we use?',
  blocking: true,
  pinned: false,
  urgent: false,
  attention: 'waiting',
  holds: {
    action: 'merge',
    label: 'merge',
    subject: { kind: 'card', id: U(90), ref: 'GWP-45' },
  },
});
const fyi = (n: number, over: Partial<DeskItemDto> = {}) =>
  deskItem({
    id: U(10 + n),
    kind: 'alert',
    subkind: null,
    title: `Heads-up ${n}`,
    blocking: false,
    pinned: false,
    urgent: false,
    attention: 'fyi',
    holds: null,
    markReadable: true,
    ...over,
  });
const released = fyi(9, {
  kind: 'question',
  title: 'Old environment question',
  releasedNote: 'GWP-45 merged at 01:57, no longer needs you',
});
const stopped = fyi(8, { subkind: 'release_failed', title: 'Release stopped', markReadable: false });

const list = (items: DeskItemDto[]) => {
  const open = items.filter((i) => i.status === 'open');
  const w = open.filter((i) => i.attention === 'waiting').length;
  return { items, counts: { open: w, waiting: w, fyi: open.length - w, blocking: 0, urgent: 0 } };
};

const idsOf = (body: unknown) => (body as { ids: string[] }).ids;

function show(items: DeskItemDto[], closed: DeskItemDto[] = [], more: Parameters<typeof stubApi>[1] = []) {
  const calls = stubApi('owner', [
    ...more,
    ['GET /api/desk?', (c) => (c.url.includes('status=closed') ? list(closed) : list(items))],
    ['POST /api/desk/mark-read', (c) => ({ dismissed: idsOf(c.body), alreadyDismissed: [], skipped: [] })],
    ['POST /api/desk/restore', (c) => ({ restored: idsOf(c.body), alreadyOpen: [], skipped: [] })],
  ]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>
          <Desk />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return calls;
}

describe('Desk sections', () => {
  it('shows Waiting on you above For your information, with counts, the holds line and the released note', async () => {
    show([waiting, fyi(1), released, stopped]);
    const w = await screen.findByTestId('desk-waiting');
    const f = screen.getByTestId('desk-fyi');
    expect(w.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Waiting on you/ })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /For your information/ })).toBe(f);
    expect(screen.getByTestId('desk-waiting-count')).toHaveTextContent('1');
    expect(screen.getByTestId('desk-fyi-count')).toHaveTextContent('3');
    expect(within(w).getByTestId('desk-holds')).toHaveTextContent('Holds GWP-45: merge');
    expect(within(f).getByTestId('desk-released-note')).toHaveTextContent(
      'GWP-45 merged at 01:57, no longer needs you',
    );
    expect(screen.getByTestId('desk-counts')).toHaveTextContent('1 waiting on you · 3 for your information');
  });

  it('offers Dismiss only on read-safe FYI items; a waiting question gets Decline', async () => {
    show([waiting, fyi(1), stopped]);
    const w = await screen.findByTestId('desk-waiting');
    expect(within(w).queryByTestId('desk-dismiss-read')).toBeNull();
    expect(within(w).queryByRole('button', { name: /^Dismiss/ })).toBeNull();
    expect(within(w).getByRole('button', { name: 'Decline' })).toBeInTheDocument();
    const item1 = screen.getByTestId(`desk-item-${U(11)}`);
    expect(within(item1).getByRole('button', { name: 'Dismiss Heads-up 1' })).toBeInTheDocument();
    const stoppedEl = screen.getByTestId(`desk-item-${U(18)}`);
    expect(within(stoppedEl).queryByTestId('desk-dismiss-read')).toBeNull();
  });

  it('Mark all as read sends one request with the shown read-safe FYI ids, then Undo restores them', async () => {
    const user = userEvent.setup();
    const calls = show([waiting, fyi(1), fyi(2), stopped]);
    await user.click(await screen.findByRole('button', { name: 'Mark all as read' }));
    await screen.findByText('2 items marked as read');
    const posts = calls.filter((c) => c.method === 'POST' && c.url === '/api/desk/mark-read');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ ids: [U(11), U(12)] });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/desk/restore')).toHaveLength(1),
    );
    expect(calls.find((c) => c.url === '/api/desk/restore')!.body).toEqual({ ids: [U(11), U(12)] });
  });

  it('Mark all as read only sends what the active filter shows', async () => {
    const user = userEvent.setup();
    const question = fyi(3, { kind: 'question', title: 'A non-blocking question' });
    const calls = show([waiting, fyi(1), question]);
    await user.click(await screen.findByRole('button', { name: /^Questions/ }));
    await user.click(await screen.findByRole('button', { name: 'Mark all as read' }));
    await screen.findByText('1 item marked as read');
    expect(calls.find((c) => c.url === '/api/desk/mark-read')!.body).toEqual({ ids: [U(13)] });
  });

  it('the one-click Dismiss sends one id and offers Undo', async () => {
    const user = userEvent.setup();
    const calls = show([fyi(1)]);
    await user.click(await screen.findByRole('button', { name: 'Dismiss Heads-up 1' }));
    await screen.findByText('Dismissed');
    expect(calls.find((c) => c.url === '/api/desk/mark-read')!.body).toEqual({ ids: [U(11)] });
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
  });

  it('says so when nothing is waiting on you', async () => {
    show([fyi(1)]);
    expect(await screen.findByTestId('desk-waiting-empty')).toHaveTextContent('Nothing is waiting on you');
  });

  it('History shows a dismissed item as Dismissed with Restore', async () => {
    const user = userEvent.setup();
    const gone = fyi(5, {
      status: 'dismissed',
      markReadable: undefined,
      restorable: true,
      title: 'Read one',
    });
    const calls = show([waiting], [gone]);
    await user.click(await screen.findByText(/Answered and closed/));
    const row = screen.getByTestId(`desk-closed-${U(15)}`);
    expect(within(row).getByTestId('desk-closed-status')).toHaveTextContent('Dismissed');
    await user.click(within(row).getByRole('button', { name: 'Restore Read one' }));
    await screen.findByText('Restored');
    expect(calls.find((c) => c.url === '/api/desk/restore')!.body).toEqual({ ids: [U(15)] });
  });
});

describe('desk helpers', () => {
  it('splitByAttention keeps the order and puts items without attention in waiting', () => {
    const a = { id: 'a', attention: 'fyi' as const };
    const b = { id: 'b', attention: 'waiting' as const };
    const c = { id: 'c', attention: undefined };
    expect(splitByAttention([a, b, c])).toEqual({ waiting: [b, c], fyi: [a] });
  });
  it('holdsText names the card, release or deploy', () => {
    const h = (
      kind: 'card' | 'release' | 'deploy' | 'request' | 'other',
      ref: string | null,
      label: string,
    ) => ({
      holds: { action: 'other' as const, label, subject: { kind, id: null, ref } },
    });
    expect(holdsText(h('card', 'GWP-45', 'merge'))).toBe('Holds GWP-45: merge');
    expect(holdsText(h('release', '2.4', 'approve release'))).toBe('Holds release 2.4: approve release');
    expect(holdsText(h('deploy', 'prod', 'approve deploy'))).toBe('Holds deploy prod: approve deploy');
    expect(holdsText(h('other', null, 'answer question'))).toBe('Waiting on you: answer question');
    expect(holdsText({ holds: null })).toBeNull();
  });
  it('markedReadText counts the items and what was left', () => {
    expect(markedReadText(1, 0)).toBe('1 item marked as read');
    expect(markedReadText(3, 2)).toBe('3 items marked as read (2 left: they need you or a decision)');
  });
});
