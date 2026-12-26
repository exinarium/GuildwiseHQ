/* eslint-disable @typescript-eslint/no-explicit-any */
import type { OrgProvider, WorkstationDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyDraft, endpointOf, secretOf } from '../components/providers/CredentialFields.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { ModelProviders } from '../components/workstations/ModelProviders.tsx';
import { OrgProviders } from '../pages/OrgProviders.tsx';

// Sealing is swapped for a recorder: the test reads what would have been sealed and the endpoint it is bound to.
const sealed: { text: string; endpoint?: string }[] = [];
vi.mock('@aom/shared', async (orig) => ({
  ...(await orig<typeof import('@aom/shared')>()),
  sealProviderKey: async (_k: string, text: string, b: { endpoint?: string }) => {
    sealed.push({ text, endpoint: b?.endpoint });
    return `h2.sealed-${text.length}`;
  },
}));

const WS = '0192f3a0-0000-7000-8000-0000000000c1';
const W1 = '0192f3a0-0000-7000-8000-0000000000a1';
const ws = {
  id: WS,
  name: 'Desktop',
  connected: true,
  status: 'active',
  platform: 'linux',
  runtimes: [
    { id: 'claude-code', version: '1', available: true, capabilities: ['shell'] },
    { id: 'direct-model', version: '1', available: true, capabilities: [], providers: [], keys: [] },
  ],
  repos: [],
} as unknown as WorkstationDto;
const gateway = {
  provider: 'gateway',
  label: 'Anthropic-compatible gateway',
  configured: false,
  detail: null,
  baseUrl: null,
  models: [],
  setAt: null,
  setByName: null,
  generation: 0,
  cap: {
    monthlyMicros: null,
    spendMicros: 0,
    unknownCostTurns: 0,
    percent: null,
    state: 'none',
    month: '2026-10',
    resetsAt: '2026-11-01T00:00:00.000Z',
  },
  workstations: [
    {
      workstationId: W1,
      name: 'Desktop',
      ownerName: 'Olga',
      online: true,
      supported: true,
      status: 'not_shared',
      overriddenByOwn: false,
      keyId: 'key-Desktop',
      publicKey: 'pub-Desktop',
      canShare: false,
    },
  ],
} as unknown as OrgProvider;

type Call = { method: string; url: string; body?: any };
let calls: Call[];
beforeEach(() => {
  calls = [];
  sealed.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      const json = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      if (url.endsWith('/sudo-key')) return json({ keyId: 'k1', publicKey: 'AAAA' });
      if (url.startsWith('/api/auth/me') || url === '/api/me')
        return json({
          user: { id: 'u', email: 'o@x.test', displayName: 'Olga' },
          activeOrg: { id: 'o', name: 'Org', role: 'owner' },
        });
      if (url === '/api/org/providers' && method === 'GET') return json({ providers: [gateway] });
      if (url.startsWith('/api/org/model-prices')) return json({ prices: [] });
      if (url.includes('/providers')) return json({ queued: true }, method === 'GET' ? 200 : 202);
      if (url.startsWith('/api/workstations')) return json({ workstations: [ws] });
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}
    >
      <ToastProvider>
        <MemoryRouter>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
const puts = () => calls.filter((c) => c.method === 'PUT');

describe('a gateway base URL ending in /v1', () => {
  it('is saved without /v1 in the sealed fields and the endpoint; other backends and paths are kept', () => {
    const d = { ...emptyDraft(), fields: { baseUrl: ' http://localhost:8080/V1/ ', authToken: '' } };
    expect(JSON.parse(secretOf('gateway', d))).toEqual({ baseUrl: 'http://localhost:8080' });
    expect(endpointOf('gateway', d)).toBe('http://localhost:8080');
    const proxy = { ...emptyDraft(), fields: { baseUrl: 'https://host/proxy/anthropic' } };
    expect(endpointOf('gateway', proxy)).toBe('https://host/proxy/anthropic');
    const bedrock = {
      ...emptyDraft(),
      fields: { region: 'us-east-1', baseUrl: 'https://vpce.example.com/v1' },
    };
    expect(JSON.parse(secretOf('bedrock', bedrock)).baseUrl).toBe('https://vpce.example.com/v1');
    expect(endpointOf('openai-compatible', { ...emptyDraft(), baseUrl: ' http://localhost:11434/v1 ' })).toBe(
      'http://localhost:11434/v1',
    );
  });

  it('on a workstation: shows the note, keeps Save enabled and seals the URL without /v1', async () => {
    const user = userEvent.setup();
    wrap(<ModelProviders w={ws} canEdit />);
    await user.click(screen.getByTestId('backend-edit-gateway'));
    expect(screen.getByText('Gateway key (optional)')).toBeInTheDocument();
    expect(screen.getByText(/leave empty for a server that needs none/)).toBeInTheDocument();
    await user.type(screen.getByTestId('backend-field-gateway-baseUrl'), 'http://localhost:8080');
    expect(screen.queryByTestId('backend-gateway-v1-note')).toBeNull();
    await user.type(screen.getByTestId('backend-field-gateway-baseUrl'), '/v1');
    expect(screen.getByTestId('backend-gateway-v1-note')).toHaveTextContent(
      'Claude Code adds /v1/messages itself, so /v1 was removed. Saved as http://localhost:8080',
    );
    await user.type(screen.getByTestId('backend-models-gateway'), 'qwen3-coder');
    expect(screen.getByTestId('backend-save-gateway')).toBeEnabled();
    await user.click(screen.getByTestId('backend-save-gateway'));
    await waitFor(() => expect(puts().length).toBe(1));
    expect(JSON.parse(sealed[0]?.text ?? '{}')).toEqual({ baseUrl: 'http://localhost:8080' });
    expect(sealed[0]?.endpoint).toBe('http://localhost:8080');
    expect(puts()[0]?.body.baseUrl).toBe('http://localhost:8080');
  });

  it('for the organization: shows the note and sends the URL without /v1', async () => {
    const user = userEvent.setup();
    wrap(<OrgProviders />);
    await user.click(await screen.findByTestId('org-provider-set-gateway'));
    await user.type(screen.getByTestId('org-set-field-gateway-baseUrl'), 'http://localhost:8080/V1/');
    expect(screen.getByTestId('org-set-gateway-v1-note')).toHaveTextContent(/\/v1 was removed/);
    await user.type(screen.getByTestId('org-set-models-gateway'), 'qwen3-coder');
    await user.click(screen.getByTestId('org-set-send'));
    await waitFor(() => expect(puts().find((c) => c.url === '/api/org/providers/gateway')).toBeTruthy());
    const put = puts().find((c) => c.url === '/api/org/providers/gateway') as Call;
    expect(put.body.baseUrl).toBe('http://localhost:8080');
    expect(sealed.every((s) => s.endpoint === 'http://localhost:8080')).toBe(true);
    expect(JSON.parse(sealed[0]?.text ?? '{}')).toEqual({ baseUrl: 'http://localhost:8080' });
  });
});
