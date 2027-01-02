import { BOOTSTRAP_WORDS, type DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { DeskItem } from '../pages/Desk.tsx';

// A Desk item a project setup waits on leads back to that setup's page.
const JOB = '0192f3a0-0000-7000-8000-0000000000aa';
const item = (over: Partial<DeskItemDto> = {}): DeskItemDto =>
  ({
    id: '0192f3a0-0000-7000-8000-000000000098',
    kind: 'tool',
    subkind: 'on_list',
    status: 'open',
    routedTo: 'manager',
    title: "Install Node.js on Pieter's Mac",
    body: 'The setup needs it.',
    doing: null,
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'decline', label: 'Not now' },
    ],
    data: { workstationId: '0192f3a0-0000-7000-8000-000000000001', toolId: 'node', toolLabel: 'Node.js' },
    recommendation: null,
    blocking: false,
    pinned: false,
    urgent: false,
    affectedCardIds: [],
    affectedCount: 0,
    askedBy: { kind: 'system' },
    card: null,
    projectId: null,
    dedupEntries: [],
    answer: null,
    answerOption: null,
    answeredAt: null,
    answeredByName: null,
    decisionPolicy: 'owner_only',
    canAnswer: true,
    createdAt: '2026-11-28T10:00:00.000Z',
    ...over,
  }) as unknown as DeskItemDto;

const mount = (i: DeskItemDto) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <DeskItem item={i} bare />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );

beforeEach(() =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })),
  ),
);
afterEach(() => vi.unstubAllGlobals());

describe('Desk: Back to the setup', () => {
  it('an open item a setup waits on links to that setup page', () => {
    mount(item({ setupJobId: JOB }));
    const link = screen.getByTestId('desk-back-to-setup');
    expect(link.textContent).toBe(BOOTSTRAP_WORDS.backToSetup);
    expect(link.getAttribute('href')).toBe(`/new/${JOB}`);
  });

  it('an item no setup waits on has no such link', () => {
    mount(item());
    expect(screen.queryByTestId('desk-back-to-setup')).toBeNull();
  });

  it('an answered item has no such link', () => {
    mount(item({ setupJobId: JOB, status: 'answered' } as Partial<DeskItemDto>));
    expect(screen.queryByTestId('desk-back-to-setup')).toBeNull();
  });
});
