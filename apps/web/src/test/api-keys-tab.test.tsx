import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiKeysTab } from '../components/orgsettings/ApiKeysTab.tsx';

afterEach(() => vi.unstubAllGlobals());

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
const SECRET = `gwo_${'A'.repeat(43)}`;

const key = (over: Record<string, unknown> = {}) => ({
  id: '0192f3a0-0000-7000-8000-0000000000k1'.replace('k', '0'),
  name: 'ci-bot',
  operator: 'api-key:ci-bot',
  prefix: SECRET.slice(0, 12),
  scopes: ['board:read'],
  projectIds: [PROJECT],
  cardAccess: 'own',
  ipAllowList: [],
  status: 'active',
  createdAt: '2026-12-01T10:00:00.000Z',
  createdBy: 'Owner',
  expiresAt: '2027-03-01T10:00:00.000Z',
  revokedAt: null,
  revokedBy: null,
  lastUsedAt: null,
  ...over,
});

function stub() {
  let keys = [key()];
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      let out: unknown = {};
      if (url === '/api/org/api-keys' && method === 'GET') out = { keys };
      else if (url === '/api/org/api-keys' && method === 'POST') {
        const created = key({
          id: '0192f3a0-0000-7000-8000-0000000000k2'.replace('k', '0'),
          name: body.name,
        });
        keys = [...keys, created];
        return new Response(JSON.stringify({ key: created, secret: SECRET }), { status: 201 });
      } else if (url.endsWith('/revoke')) {
        keys = keys.map((k) => ({ ...k, status: 'revoked' }));
        out = { key: keys[0] };
      } else if (url === '/api/projects')
        out = {
          projects: [{ id: PROJECT, orgId: 'o', key: 'TOY', name: 'Toy', status: 'active', myRole: 'owner' }],
        };
      return new Response(JSON.stringify(out), { status: 200 });
    }),
  );
  return calls;
}

function renderTab(canCreate = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ApiKeysTab canCreate={canCreate} />
    </QueryClientProvider>,
  );
  return { qc, user: userEvent.setup() };
}

describe('the API keys tab', () => {
  it('lists keys with their prefix and never a secret', async () => {
    stub();
    renderTab();
    expect(await screen.findByText('ci-bot')).toBeTruthy();
    expect(screen.getByText(/gwo_AAAAAAAA/)).toBeTruthy();
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('hides the New key button from an Admin', async () => {
    stub();
    renderTab(false);
    await screen.findByText('ci-bot');
    expect(screen.queryByTestId('new-api-key')).toBeNull();
  });

  it('shows the secret once in the create dialog and keeps it out of the query cache and the list', async () => {
    const calls = stub();
    const { qc, user } = renderTab();
    await screen.findByText('ci-bot');
    await user.click(screen.getByTestId('new-api-key'));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'deploy-bot');
    await user.click(within(dialog).getByLabelText(/board:read/));
    await user.click(await within(dialog).findByLabelText('Toy'));
    await user.click(within(dialog).getByRole('button', { name: 'Create key' }));
    expect((await screen.findByTestId('new-key-secret')).textContent).toBe(SECRET);
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({
      name: 'deploy-bot',
      scopes: ['board:read'],
      projectIds: [PROJECT],
    });
    expect(
      JSON.stringify(
        qc
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(SECRET);
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByTestId('new-key-secret')).toBeNull());
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('asks for confirmation before revoking', async () => {
    const calls = stub();
    const { user } = renderTab();
    await screen.findByText('ci-bot');
    await user.click(screen.getByRole('button', { name: /revoke/i }));
    expect(calls.some((c) => c.url.endsWith('/revoke'))).toBe(false);
    const confirm = await screen.findByRole('alertdialog').catch(() => screen.findByRole('dialog'));
    await user.click(within(confirm).getByRole('button', { name: /revoke/i }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/revoke'))).toBe(true));
  });
});
