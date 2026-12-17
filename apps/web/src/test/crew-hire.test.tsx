import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrewHireDialog } from '../components/crew/CrewHireDialog.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { fakeAiCapacity } from './ai-capacity-fake.ts';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const USER = ID(1);
const WS = ID(10);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const station = (runtimes: unknown[]) => ({
  id: WS,
  userId: USER,
  name: 'Desk',
  platform: 'linux',
  hostname: 'h',
  runnerVersion: '1',
  status: 'active',
  connected: true,
  lastSeenAt: null,
  runtimes,
  repos: [],
  pairedAt: new Date(0).toISOString(),
  shifts: { running: 0, limit: null },
});
const claude = (plan?: string, sandbox = 'enforced') => ({
  id: 'claude-code',
  version: '1',
  available: true,
  capabilities: ['shell'],
  sandbox,
  accounts: [
    { key: 'main', main: true, source: 'default', email: 'a@x.test', plan, login: 'ok', usage: 'ok' },
  ],
});

let stations: unknown[] = [];
let hireResponse: (() => Response | Promise<Response>) | null = null;
const fetchMock = vi.fn();
const calls = (method: string, part: string) =>
  fetchMock.mock.calls.filter(
    ([u, i]) => ((i as RequestInit)?.method ?? 'GET') === method && String(u).includes(part),
  );

const hireBody = () =>
  JSON.parse(String((calls('POST', '/api/crews/hire')[0]?.[1] as RequestInit | undefined)?.body ?? '{}'));

beforeEach(() => {
  stations = [station([claude('claude_max')])];
  hireResponse = null;
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0] as string;
    const method = init?.method ?? 'GET';
    if (path === '/api/crews/hire' && method === 'POST')
      return hireResponse ? hireResponse() : json({ crewId: 'product', workstationId: WS, agents: [] }, 201);
    if (path === '/api/workstations') return json({ workstations: stations });
    if (path === '/api/ai-capacity') return json(fakeAiCapacity(stations as never));
    if (path === '/api/agents') return json({ agents: [] });
    if (path === '/api/projects')
      return json({ projects: [{ id: ID(70), key: 'APP', name: 'App', orgId: USER, orgName: null }] });
    if (path === '/api/auth/me' || path === '/api/me')
      return json({
        user: {
          id: USER,
          email: 'o@x.test',
          displayName: 'Olga',
          kind: 'user',
          twoFactorEnabled: false,
          status: 'active',
          createdAt: '2026-10-01T10:00:00.000Z',
          lastLoginAt: null,
        },
        account: { kind: 'user' },
        isAdmin: true,
        orgs: [{ id: USER, name: 'Olga org', role: 'owner', status: 'active' }],
        activeOrg: {
          id: USER,
          name: 'Olga org',
          role: 'owner',
          status: 'active',
          plan: 'founding',
          planName: 'Founding',
          features: {},
          banners: [],
        },
        guestIn: [],
        guestProjectIds: [],
        visibleProjectIds: [],
        pendingInvitations: 0,
        twoFactor: { enabled: false, required: false, setupRequired: false },
        mustChangePassword: false,
        features: { mockUi: false },
      });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function mount(onOpenChange = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>
          <CrewHireDialog open onOpenChange={onOpenChange} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return onOpenChange;
}

describe('Hire a crew dialog', () => {
  it('shows the seat warning for the full crew on a three-seat plan only', async () => {
    mount();
    await screen.findByTestId('crew-option-full');
    await waitFor(() => expect(screen.getByTestId('ai-plan-card')).toHaveAttribute('data-state', 'known'));
    expect(screen.getByTestId('crew-over-full')).toBeTruthy();
    expect(screen.queryByTestId('crew-over-product')).toBeNull();
    await userEvent.setup().click(screen.getByRole('radio', { name: /Full crew/ }));
    expect(screen.getByTestId('ai-plan-card')).toHaveTextContent('This crew wants 5.');
  });

  it('shows the unknown state, not a warning, when the plan cannot be sized', async () => {
    stations = [station([claude(undefined)])];
    mount();
    await screen.findByTestId('ai-plan-unknown');
    expect(screen.queryByTestId('crew-over-full')).toBeNull();
    expect(screen.getByTestId('ai-plan-card')).toHaveTextContent('Not known yet');
  });

  it('hires the chosen crew in one call and refreshes the agents', async () => {
    const onOpenChange = mount();
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId('ai-plan-card')).toHaveAttribute('data-state', 'known'));
    const before = calls('GET', '/api/agents').length;
    await user.click(screen.getByRole('radio', { name: /Full crew/ }));
    await user.click(screen.getByRole('button', { name: 'Hire the crew' }));
    await waitFor(() => expect(calls('POST', '/api/crews/hire')).toHaveLength(1));
    expect(hireBody()).toMatchObject({
      crewId: 'full',
      workstationId: WS,
      projectId: ID(70),
    });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    await waitFor(() => expect(calls('GET', '/api/agents').length).toBeGreaterThan(before));
  });

  it('keeps the dialog open and shows the reason when the hire fails', async () => {
    hireResponse = () =>
      json(
        {
          error: {
            code: 'sandbox_unavailable',
            message: 'The crew was not hired. Margaret (Business analyst): Desk: cannot run agents',
          },
        },
        409,
      );
    const onOpenChange = mount();
    await waitFor(() => expect(screen.getByTestId('ai-plan-card')).toHaveAttribute('data-state', 'known'));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Hire the crew' }));
    expect(await screen.findByText(/The crew was not hired\. Margaret/)).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByRole('button', { name: 'Hire the crew' })).not.toBeDisabled();
  });

  it('is busy while the crew is being hired', async () => {
    let release: (r: Response) => void = () => {};
    hireResponse = () => new Promise<Response>((res) => (release = res));
    mount();
    await waitFor(() => expect(screen.getByTestId('ai-plan-card')).toHaveAttribute('data-state', 'known'));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Hire the crew' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hire the crew' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Hire the crew' })).toHaveAttribute('aria-busy', 'true');
    release(json({ crewId: 'product', workstationId: WS, agents: [] }, 201));
  });

  it('asks to connect a computer when there is none, and cannot submit', async () => {
    stations = [];
    mount();
    expect(await screen.findByTestId('crew-no-computer')).toHaveTextContent('Connect this computer');
    expect(screen.getByRole('button', { name: 'Hire the crew' })).toBeDisabled();
  });

  it('needs the acknowledgement on an unsandboxed computer', async () => {
    stations = [station([claude('claude_max', 'unsandboxed')])];
    mount();
    const user = userEvent.setup();
    await screen.findByTestId('crew-unsandboxed');
    await user.click(screen.getByRole('button', { name: 'Hire the crew' }));
    expect(calls('POST', '/api/crews/hire')).toHaveLength(0);
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Hire the crew' }));
    await waitFor(() => expect(calls('POST', '/api/crews/hire')).toHaveLength(1));
    expect(hireBody()).toMatchObject({
      acknowledgeUnsandboxed: true,
    });
  });
});
