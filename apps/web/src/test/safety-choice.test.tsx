import { SAFETY_STATE_WORDS } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SafetyChoice } from '../components/workstations/SafetyChoice.tsx';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (online = true) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
      <SafetyChoice workstationId="0192f3a0-0000-7000-8000-000000000001" online={online} />
    </QueryClientProvider>,
  );
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('safety choice', () => {
  it('opens with neither preset selected and Continue disabled', () => {
    wrap();
    expect(screen.getByRole('button', { name: /Balanced/ }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: /Strict/ }).getAttribute('aria-pressed')).toBe('false');
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(SAFETY_STATE_WORDS.empty)).toBeTruthy();
  });

  it('shows the 12 settings without choosing anything', async () => {
    wrap();
    await userEvent.click(screen.getByRole('button', { name: /See the 12 settings/ }));
    expect(screen.getAllByRole('row')).toHaveLength(13);
    expect(screen.getByRole('button', { name: /Balanced/, hidden: true }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('proposes the clicked preset and says the computer asks for the passkey', async () => {
    fetchMock.mockResolvedValue(json({ commandId: 'c1' }, 202));
    wrap();
    await userEvent.click(screen.getByRole('button', { name: /Strict/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByText(SAFETY_STATE_WORDS.sent)).toBeTruthy());
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/safety-requests');
    expect(JSON.parse(init.body as string)).toEqual({ kind: 'preset', preset: 'strict' });
  });

  it('shows the failed state and keeps nothing changed when the request is refused', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 'workstation_offline', message: 'offline' } }, 409));
    wrap();
    await userEvent.click(screen.getByRole('button', { name: /Balanced/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByText(/The change was not made/)).toBeTruthy());
  });

  it('cannot continue while the computer is offline', async () => {
    wrap(false);
    await userEvent.click(screen.getByRole('button', { name: /Balanced/ }));
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(SAFETY_STATE_WORDS.offline)).toBeTruthy();
  });
});
