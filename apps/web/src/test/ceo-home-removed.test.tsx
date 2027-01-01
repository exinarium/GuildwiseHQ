import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CeoHomeNotice, QueuedBanner } from '../components/ceo/CeoChatExtras.tsx';
import { chatErrorText } from '../lib/chatErrorText.ts';
import { keysForEvent } from '../ws/invalidate.ts';

afterEach(() => vi.unstubAllGlobals());

function wrap(ui: React.ReactNode) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('the CEO’s removed computer', () => {
  it('says the computer was removed and offers to choose one, never "offline"', () => {
    wrap(<CeoHomeNotice home={{ state: 'removed', removedName: 'Mac', choices: 2 }} ceoName="Ada" waiting />);
    const n = screen.getByTestId('ceo-home-removed');
    expect(n.textContent).toContain('Mac was removed, so Ada has no computer to work on.');
    expect(n.textContent).toContain('Your waiting messages are sent once Ada has a computer.');
    expect(screen.getByRole('link', { name: 'Choose a computer' }).getAttribute('href')).toBe(
      '/org/ceo?tab=workstations',
    );
    expect(screen.queryByText(/offline/i)).toBeNull();
  });

  it('offers to add a computer when there is none to choose', () => {
    wrap(<CeoHomeNotice home={{ state: 'removed', removedName: null, choices: 0 }} ceoName="Ada" />);
    expect(screen.getByTestId('ceo-home-removed').textContent).toContain('The computer was removed');
    expect(screen.getByRole('link', { name: 'Add a computer' }).getAttribute('href')).toBe(
      '/settings/computers',
    );
    expect(screen.queryByText(/offline/i)).toBeNull();
  });

  it('shows nothing for a home that is only offline', () => {
    wrap(<CeoHomeNotice home={{ state: 'offline', removedName: null, choices: 1 }} ceoName="Ada" />);
    expect(screen.queryByTestId('ceo-home-removed')).toBeNull();
  });

  it('the queued banner does not wait for a removed computer to come back', () => {
    const state = {
      agentName: 'Ada',
      workstation: null,
      home: { state: 'removed', removedName: 'Mac', choices: 0 },
      queued: [
        { turnId: 't1', messageId: 'm1', body: 'hi', queuedAt: new Date().toISOString(), stale: false },
      ],
    } as never;
    wrap(<QueuedBanner state={state} notice={null} />);
    const banner = screen.getByTestId('ceo-queued');
    expect(banner.textContent).toContain('Queued: Ada answers once Ada has a computer again.');
    expect(banner.textContent).not.toMatch(/is back|offline/i);
  });

  it('words the removed error without "offline"', () => {
    const t = chatErrorText('ceo_computer_removed', 'Ada');
    expect(t).toContain('was removed');
    expect(t).not.toMatch(/offline/i);
  });

  it('live computer and agent events refresh the stranded computers and the CEO', () => {
    const ws = keysForEvent({
      type: 'WorkstationPaired',
      streamId: 'workstation-1',
      projectId: null,
    } as never).map((k: readonly unknown[]) => k.join('/'));
    expect(ws).toEqual(expect.arrayContaining(['agent-homes', 'move-targets', 'ceo']));
    const ag = keysForEvent({ type: 'AgentRehomed', streamId: 'agent-1', projectId: null } as never).map(
      (k: readonly unknown[]) => k.join('/'),
    );
    expect(ag).toEqual(expect.arrayContaining(['agent-homes', 'ceo']));
  });
});
