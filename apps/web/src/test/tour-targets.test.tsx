import type { MeResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CreditCard, LifeBuoy } from 'lucide-react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformShell } from '../components/platform/PlatformShell.tsx';
import { AppShell } from '../components/shell/AppShell.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { type TourRole, tourSteps } from '../lib/tour.ts';

// the hosted build adds Billing and Support to the platform navigation
vi.mock('../extension/index.ts', () => ({
  ext: {
    platformNav: [
      { to: '/platform/billing', label: 'Billing', icon: CreditCard },
      { to: '/platform/support', label: 'Support', icon: LifeBuoy },
    ],
  },
}));

const U = '0192f3a0-0000-7000-8000-000000000001';
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

function setViewport(desktop: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: desktop && /min-width:\s*(1024|768|640)px/.test(query),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const makeMe = (role: 'owner' | 'member' | 'guest' | 'platform'): MeResponse =>
  ({
    user: {
      id: U,
      email: 'o@example.test',
      displayName: 'Olive Owner',
      kind: role === 'platform' ? 'super_admin' : 'user',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastLoginAt: null,
      timezone: 'UTC',
      // the tour stays closed: the test looks at the screen it would point at
      tour: { status: 'dismissed', step: 0 },
    },
    account: { kind: role === 'platform' ? 'super_admin' : 'user' },
    isAdmin: role === 'owner',
    orgs: role === 'platform' ? [] : [{ id: U, name: 'Acme', role, status: 'active' }],
    activeOrg:
      role === 'platform'
        ? null
        : {
            id: U,
            name: 'Acme',
            role,
            status: 'active',
            mode: 'dev',
            plan: 'starter',
            planName: 'Starter',
            features: {},
            requireTwoFactor: false,
            simulation: false,
            banners: [],
            gate: null,
          },
    guestIn: [],
    guestProjectIds: [],
    visibleProjectIds: [],
    pendingInvitations: 0,
    mustChangePassword: false,
    twoFactor: { enabled: false, required: false, setupRequired: false },
    features: { mockUi: false, whatsNew: false },
  }) as unknown as MeResponse;

let me: MeResponse;
beforeEach(() => {
  setViewport(true);
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/auth/me') return json(me);
      if (url.startsWith('/api/desk'))
        return json({ items: [], counts: { open: 0, blocking: 0, urgent: 0 } });
      if (url.startsWith('/api/projects')) return json({ projects: [] });
      if (url.startsWith('/api/agents')) return json({ agents: [] });
      if (url.startsWith('/api/chats')) return json({ chats: [] });
      if (url === '/api/workstations') return json({ workstations: [] });
      if (url === '/api/setup-checklist')
        return json({ steps: [], doneCount: 0, complete: false, dismissed: true, hub: null });
      return json({});
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function renderAppShell() {
  return render(
    <QueryClientProvider client={client()}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route element={<AppShell name="Olive" live="open" />}>
              <Route path="*" element={<p data-testid="page">page</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const target = (id: string) => document.querySelector(`[data-tour="${id}"]`);
/** The sidebar entries the shell rendered for this user (what it hands the tour as `navIds`). */
const renderedNav = () =>
  new Set(
    [...document.querySelectorAll('[data-tour^="nav-"]')].map((e) =>
      (e.getAttribute('data-tour') as string).slice(4),
    ),
  );

describe('every tour step points at an element of the 2.0 shell', () => {
  const roles: Array<['owner' | 'member' | 'guest', TourRole]> = [
    ['owner', 'manager'],
    ['member', 'member'],
    ['guest', 'guest'],
  ];
  for (const [orgRole, tourRole] of roles)
    it(`the ${tourRole} tour, on a desktop`, async () => {
      me = makeMe(orgRole);
      renderAppShell();
      await screen.findByTestId('page');
      await waitFor(() => expect(target('user-menu')).not.toBeNull());
      const nav = renderedNav();
      for (const id of ['home', 'desk', 'projects', 'health', 'settings']) expect(nav.has(id), id).toBe(true);
      const steps = tourSteps(tourRole, nav);
      for (const s of steps) if (s.target) expect(target(s.target), `${s.id} → ${s.target}`).not.toBeNull();
      // the main menu steps are all there: none is dropped because its element is missing
      for (const id of ['home', 'desk', 'projects', 'health', 'settings'])
        expect(steps.map((s) => s.id)).toContain(id);
    });

  it('the Help step lights the account menu, which holds Help', async () => {
    me = makeMe('owner');
    const user = userEvent.setup();
    renderAppShell();
    await waitFor(() => expect(target('user-menu')).not.toBeNull());
    const help = tourSteps('manager', renderedNav()).find((s) => s.id === 'help');
    expect(help?.target).toBe('user-menu');
    await user.click(target('user-menu') as HTMLElement);
    const item = await screen.findByTestId('menu-help');
    expect(item).toHaveAttribute('href', '/help');
    expect(item).toHaveTextContent('Help');
  });

  it('the Ask DevOps step lights the wrench button with that name', async () => {
    me = makeMe('owner');
    renderAppShell();
    await waitFor(() => expect(target('ask-devops')).not.toBeNull());
    expect(target('ask-devops')).toHaveAccessibleName('Ask DevOps');
  });

  it('on a phone the sidebar steps are in the drawer; search and Ask DevOps are absent and get skipped', async () => {
    setViewport(false);
    me = makeMe('owner');
    renderAppShell();
    await screen.findByTestId('page');
    expect(target('page-help')).not.toBeNull();
    expect(target('palette')).toBeNull();
    expect(target('ask-devops')).toBeNull();
  });
});

describe('every platform tour step points at an element of the platform area', () => {
  it('with Billing and Support of the hosted build', async () => {
    me = makeMe('platform');
    render(
      <QueryClientProvider client={client()}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/platform']}>
            <Routes>
              <Route path="/platform" element={<PlatformShell />}>
                <Route index element={<p data-testid="page">orgs</p>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    await screen.findByTestId('page');
    for (const s of tourSteps('platform', new Set()))
      if (s.target) expect(target(s.target), `${s.id} → ${s.target}`).not.toBeNull();
  });
});
