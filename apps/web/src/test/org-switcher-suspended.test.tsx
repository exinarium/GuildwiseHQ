import type { MeResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgSwitcher } from '../components/shell/OrgSwitcher.tsx';
import { ToastProvider } from '../components/ui.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;

const ME = {
  user: { id: ID(1), email: 'o@example.test', displayName: 'Olive Owner', kind: 'user', status: 'active' },
  account: { kind: 'user' },
  isAdmin: true,
  orgs: [
    { id: ID(10), name: 'Acme', role: 'owner', status: 'active' },
    { id: ID(11), name: 'Old Shop', role: 'admin', status: 'suspended' },
  ],
  activeOrg: {
    id: ID(10),
    name: 'Acme',
    role: 'owner',
    status: 'active',
    plan: 'starter',
    planName: 'Starter',
    features: {},
    banners: [],
  },
  guestIn: [],
  guestProjectIds: [],
  visibleProjectIds: [],
  pendingInvitations: 0,
  mustChangePassword: false,
  twoFactor: { enabled: false, required: false, setupRequired: false },
  features: { mockUi: false },
} as unknown as MeResponse;

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('OrgSwitcher', () => {
  it('lists a suspended organization with the word suspended, not dimmed with opacity', async () => {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <MemoryRouter>
            <OrgSwitcher me={ME} />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    await user.click(screen.getByTestId('org-switcher'));
    const list = await screen.findByRole('list', { name: 'Your organizations' });
    const item = within(list).getByRole('button', { name: /Old Shop/ });
    expect(item).toHaveTextContent('· suspended');
    expect(item.className).not.toMatch(/opacity-/);
    expect(within(list).getByRole('button', { name: /Acme/ }).className).not.toMatch(/opacity-/);
  });
});
