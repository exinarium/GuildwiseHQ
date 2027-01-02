import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agents } from '../pages/Agents.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const USER = ID(1);
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

let projectsList: unknown[] = [];
const fetchMock = vi.fn();
beforeEach(() => {
  projectsList = [];
  fetchMock.mockReset().mockImplementation(async (url: string) => {
    const path = url.split('?')[0];
    if (path === '/api/workstations') return json({ workstations: [] });
    if (path === '/api/hr/board')
      return json({ windowDays: 30, agents: [], recommendations: [], roleUpdates: [] });
    if (path === '/api/agents') return json({ agents: [] });
    if (path === '/api/roles') return json({ roles: [] });
    if (path === '/api/projects') return json({ projects: projectsList });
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

const mount = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <Agents />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

describe('Agents page and crews', () => {
  it('shows the first-run state when there is no project and no agent', async () => {
    mount();
    const empty = await screen.findByTestId('agents-first-run');
    expect(empty).toHaveTextContent('So far it is you and Ada');
    expect(empty).toHaveTextContent(
      'You do not need to work out who to hire. Start a project and Ada proposes the team it needs, sized to your AI plan.',
    );
    expect(screen.getByRole('link', { name: 'Start a project' })).toHaveAttribute('href', '/projects');
    expect(screen.queryByText('No agents yet')).toBeNull();
  });

  it('keeps the old empty state once there is a project, with Hire agent and Hire a crew', async () => {
    projectsList = [{ id: ID(70), key: 'APP', name: 'App', orgId: USER, orgName: null }];
    mount();
    expect(await screen.findByText('No agents yet')).toBeTruthy();
    expect(screen.queryByTestId('agents-first-run')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Hire agent' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Hire a crew' }).length).toBeGreaterThan(0);
  });

  it('opens the crew dialog from the header', async () => {
    projectsList = [{ id: ID(70), key: 'APP', name: 'App', orgId: USER, orgName: null }];
    mount();
    await userEvent.setup().click(await screen.findByTestId('crew-hire-open'));
    await waitFor(() => expect(screen.getByRole('form', { name: 'Hire a crew' })).toBeTruthy());
    expect(screen.getByTestId('crew-picker')).toBeTruthy();
  });
});

describe('Agents page: the CEO by its configured name', () => {
  it('the first-run state names the CEO', async () => {
    const base = fetchMock.getMockImplementation() as (url: string) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string) => {
      const res = await base(url);
      if (url.split('?')[0] !== '/api/auth/me') return res;
      const me = await res.json();
      return json({ ...me, activeOrg: { ...me.activeOrg, ceoName: 'Morgana' } });
    });
    mount();
    const empty = await screen.findByTestId('agents-first-run');
    await waitFor(() => expect(empty).toHaveTextContent('So far it is you and Morgana'));
    expect(empty).toHaveTextContent('Start a project and Morgana proposes the team it needs');
    expect(empty.textContent).not.toMatch(/\bAda\b/);
  });
});
