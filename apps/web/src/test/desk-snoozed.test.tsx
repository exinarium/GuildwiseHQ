import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SnoozeSelect } from '../components/SnoozeReminder.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { Desk } from '../pages/Desk.tsx';
import { deskItem, stubApi, U } from './ceo-fixtures.tsx';

afterEach(() => vi.unstubAllGlobals());

const snoozedItem = (n: number, until: string): DeskItemDto =>
  deskItem({
    id: U(90 + n),
    title: `Snoozed question ${n}`,
    followUp: { nudgedAt: null, nudgeCount: 0, snoozedUntil: until },
  });

function show(initial: string, snoozed: DeskItemDto[]) {
  let back = snoozed;
  const calls = stubApi('owner', [
    [
      'GET /api/desk?',
      (c) => {
        if (c.url.includes('snoozed=true'))
          return { items: back, counts: { open: 0, blocking: 0, urgent: 0, snoozed: back.length } };
        const open = [deskItem({ id: U(5), title: 'Tabs or spaces?' })];
        return c.url.includes('status=closed')
          ? { items: [], counts: { open: 0, blocking: 0, urgent: 0 } }
          : { items: open, counts: { open: 1, blocking: 0, urgent: 0, snoozed: back.length } };
      },
    ],
    [
      'POST /api/desk/',
      () => {
        back = [];
        return { unsnoozed: true };
      },
    ],
  ]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initial]}>
          <Desk />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return calls;
}

describe('the desk: Snoozed view', () => {
  it('shows a Snoozed chip with the count and keeps the snoozed items out of the list', async () => {
    const calls = show('/', [snoozedItem(1, '2030-01-02T09:00:00Z'), snoozedItem(2, '2030-01-03T09:00:00Z')]);
    expect(await screen.findByRole('button', { name: 'Tabs or spaces?' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Snoozed\s*2$/ })).toBeInTheDocument();
    expect(screen.queryByText('Snoozed question 1')).toBeNull();
    expect(calls.some((c) => c.url.includes('snoozed=true'))).toBe(false);
  });

  it('lists the snoozed items with the time they come back, and Unsnooze puts one back', async () => {
    const user = userEvent.setup();
    const calls = show('/?filter=snoozed', [snoozedItem(1, '2030-01-02T09:00:00Z')]);
    expect(await screen.findByTestId('desk-snoozed')).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('status=open') && c.url.includes('snoozed=true'))).toBe(true);
    expect(screen.getByText('Snoozed question 1')).toBeInTheDocument();
    expect(screen.getByTestId('snoozed-until').textContent).toMatch(/^Back /);
    expect(screen.queryByText('Tabs or spaces?')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Unsnooze Snoozed question 1' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST')).toMatchObject({
        url: `/api/desk/${U(91)}/unsnooze`,
      }),
    );
    expect(await screen.findByTestId('desk-snoozed-empty')).toHaveTextContent('Nothing is snoozed');
  });
});

describe('SnoozeSelect', () => {
  it('is not offered for a size exception', () => {
    stubApi('owner', []);
    const qc = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <SnoozeSelect item={deskItem({ kind: 'approval', subkind: 'size_exception' })} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(container.querySelector('button')).toBeNull();
  });
});
