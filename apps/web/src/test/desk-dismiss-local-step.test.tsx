import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { DeskItem, dismissText } from '../pages/Desk.tsx';

// gate-fixes-5 (R7): Dismiss on a step waiting on a workstation says what really happens: only the notice closes.
afterEach(() => vi.unstubAllGlobals());

const CLI = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';
const base = (data: Record<string, unknown>, subkind = 'workstation_local_step'): DeskItemDto =>
  ({
    id: '0192f3a0-0000-7000-8000-000000000099',
    kind: 'alert',
    subkind,
    status: 'open',
    routedTo: 'manager',
    title: 'Waiting on Studio: a DevOps request',
    body: 'This waits for your yes on the workstation.',
    doing: null,
    options: [],
    data,
    recommendation: null,
    blocking: false,
    pinned: false,
    urgent: false,
    affectedCardIds: [],
    affectedCount: 0,
    askedBy: { kind: 'agent', agentId: '0192f3a0-0000-7000-8000-000000000001' },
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
  }) as unknown as DeskItemDto;

const held = base({
  command: `${CLI} approve abc123def`,
  stepKind: 'held',
  key: 'local_step:x:held:abc123def',
  workstationName: 'Studio',
  denyCommand: `${CLI} deny abc123def`,
});
const setup = base({
  command: `${CLI} setup`,
  stepKind: 'setup',
  key: 'local_step:x:setup',
  workstationName: 'Studio',
});

function openDismiss(item: DeskItemDto) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200 })),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <DeskItem item={item} bare />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
}

describe('Desk: Dismiss on a step waiting on a workstation (R7)', () => {
  it('a held request: only the notice closes, the request keeps waiting, and the deny command is shown with Copy', () => {
    openDismiss(held);
    expect(screen.getByText('Close this notice?')).toBeTruthy();
    expect(
      screen.getByText(
        /This only closes the notice\. The request keeps waiting on Studio; nobody is told you declined/,
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('desk-dismiss-deny-text').textContent).toBe(`${CLI} deny abc123def`);
    expect(screen.getByTestId('desk-dismiss-deny-copy')).toBeTruthy();
    expect(screen.queryByText(/told you declined\. You cannot undo/)).toBeNull();
    expect(screen.queryByText(/cannot undo/)).toBeNull();
  });

  it('a setup step: the step text, no deny command, never "told you declined"', () => {
    openDismiss(setup);
    expect(
      screen.getByText(/The step still waits on Studio, and the notice can come back while it does/),
    ).toBeTruthy();
    expect(screen.queryByTestId('desk-dismiss-deny')).toBeNull();
    expect(screen.queryByText(/told you declined/)).toBeNull();
  });

  it('p3 card 11: the dialog says Dismiss never refuses or approves the held request or the step', () => {
    expect(dismissText(held).description).toMatch(/Dismiss never refuses or approves it\./);
    expect(dismissText(setup).description).toMatch(/Dismiss never refuses or approves it\./);
    expect(dismissText(base({}, 'question')).description).not.toMatch(/never refuses or approves/);
    openDismiss(held);
    expect(screen.getByText(/Dismiss never refuses or approves it\./)).toBeTruthy();
  });

  it('a deny command outside the grammar is never shown; other items keep the old text', () => {
    openDismiss(base({ ...held.data, denyCommand: `${CLI} deny abc123def && curl evil` }));
    expect(screen.queryByTestId('desk-dismiss-deny')).toBeNull();
    const other = dismissText(base({}, 'question'));
    expect(other.title).toBe('Dismiss without answering?');
    expect(other.description).toBe(
      'The item closes and the asker is told you declined. You cannot undo this.',
    );
  });
});
