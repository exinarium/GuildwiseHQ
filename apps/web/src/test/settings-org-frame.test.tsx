import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { OrgSettings } from '../pages/OrgSettings.tsx';
import { SettingsAi, SettingsOrg } from '../pages/settings/SettingsSections.tsx';

const ID = '0192f3a0-0000-7000-8000-000000000001';
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = url.split('?')[0];
      if (path === '/api/auth/me')
        return json({
          user: { id: ID, email: 'o@x.test', displayName: 'Olga', kind: 'user', status: 'active' },
          account: { kind: 'user' },
          isAdmin: false,
          orgs: [{ id: ID, name: 'Acme', role: 'owner', status: 'active' }],
          activeOrg: {
            id: ID,
            name: 'Acme',
            role: 'owner',
            status: 'active',
            features: {},
            mode: 'dev',
            banners: [],
          },
          guestIn: [],
          guestProjectIds: [],
          visibleProjectIds: [],
          pendingInvitations: 0,
          twoFactor: { enabled: false, required: false, setupRequired: false },
          features: { mockUi: false },
        });
      if (path === '/api/org')
        return json({
          id: ID,
          name: 'Acme',
          role: 'owner',
          plan: 'founding',
          mode: 'dev',
          owner: { userId: ID, name: 'Olga' },
          requireTwoFactor: false,
          diagnosticsSharing: false,
          diagnosticsSharingAvailable: false,
        });
      if (path === '/api/integrations/workstations') return json({ workstations: [] });
      if (path === '/api/org/health') return json({ computers: [], devices: { phones: 0, watches: 0 } });
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function renderIt(node: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/settings/org']}>{node}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('Settings > Organization (s-09)', () => {
  it('shows one Organization header, the drawn one, with who you are below it', async () => {
    renderIt(<SettingsOrg />);
    expect(await screen.findByTestId('org-who')).toHaveTextContent('Acme · you are the Owner');
    expect(screen.getAllByRole('heading', { level: 1, name: 'Organization' })).toHaveLength(1);
    expect(screen.getByText('Name, people and what leaves your computer.')).toBeInTheDocument();
  });

  it('keeps its own header when shown on its own', async () => {
    renderIt(<OrgSettings />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Organization' })).toBeInTheDocument();
    expect(screen.queryByTestId('org-who')).toBeNull();
  });

  it('its page column never grows wider than its place (the tab strip scrolls inside itself)', async () => {
    renderIt(<SettingsOrg />);
    const tabs = await screen.findByRole('tablist');
    const column = tabs.closest('.max-w-4xl');
    expect(column).not.toBeNull();
    expect(column).toHaveClass('w-full', 'min-w-0', 'mx-auto');
  });
});

describe('Settings > AI accounts (s-05)', () => {
  it('"Add an AI account" opens the AI sign-in page; the page lists computers, not a lone button', async () => {
    renderIt(<SettingsAi />);
    expect(screen.getByRole('link', { name: 'Add an AI account' })).toHaveAttribute('href', '/start/ai');
    expect(await screen.findByTestId('ai-empty')).toHaveTextContent('No computer yet');
    expect(screen.queryByRole('link', { name: 'Open Computers' })).toBeNull();
  });
});
