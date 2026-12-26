import type { ReportedEndpoint, WorkstationDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { LocalEndpoints } from '../components/workstations/LocalEndpoints.tsx';

const WS = '0192f3a0-0000-7000-8000-0000000000c1';

const ws = (endpoints: ReportedEndpoint[], settings: WorkstationDto['localEndpointSettings'] = []) =>
  ({
    id: WS,
    name: 'Desktop',
    connected: true,
    runtimes: [{ id: 'direct-model', version: '1', available: true, capabilities: [], endpoints }],
    localEndpointSettings: settings,
  }) as unknown as WorkstationDto;

const ep = (over: Partial<ReportedEndpoint> = {}): ReportedEndpoint => ({
  endpoint: '127.0.0.1:8080',
  uses: [{ scope: 'gateway' }],
  probe: 'ok',
  context: { tokens: 131072, source: 'llama-server' },
  ...over,
});

let calls: Array<{ method: string; url: string; body?: any }>;
beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: init.method ?? 'GET',
        url,
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (ui: React.ReactElement) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
};

describe('local model endpoints', () => {
  it('renders nothing when the runner reports no local endpoint', () => {
    wrap(<LocalEndpoints w={ws([])} canEdit />);
    expect(screen.queryByTestId('local-endpoints')).toBeNull();
  });

  it('shows the reported size and no warning at or above 80,000 tokens', () => {
    wrap(
      <LocalEndpoints
        w={ws([ep(), ep({ endpoint: '10.0.0.5:8000', context: { tokens: 80000, source: 'vllm' } })])}
        canEdit
      />,
    );
    const sizes = screen.getAllByTestId('local-endpoint-size');
    expect(sizes[0]).toHaveTextContent('131,072 tokens (reported by llama-server)');
    expect(sizes[1]).toHaveTextContent('80,000 tokens');
    expect(screen.queryByTestId('local-endpoint-context-warning')).toBeNull();
    expect(screen.queryByTestId('local-endpoint-context')).toBeNull();
  });

  it('warns below 80,000 tokens', () => {
    wrap(
      <LocalEndpoints
        w={ws([ep({ context: { tokens: 32768, source: 'llama-server', slots: 4 } })])}
        canEdit
      />,
    );
    expect(screen.getByTestId('local-endpoint-size')).toHaveTextContent('per slot, 4 slots');
    expect(screen.getByTestId('local-endpoint-context-warning')).toHaveTextContent(
      "this model's window is 32,768 tokens, so shifts will fail or be cut",
    );
  });

  it('unknown: a manual size field, the warning from it, and the manual size and limit save', async () => {
    const user = userEvent.setup();
    wrap(<LocalEndpoints w={ws([ep({ probe: 'unknown', context: undefined })])} canEdit />);
    expect(screen.getByTestId('local-endpoint-size')).toHaveTextContent('unknown');
    await user.type(screen.getByTestId('local-endpoint-context'), '16384');
    expect(screen.getByTestId('local-endpoint-context-warning')).toBeInTheDocument();
    await user.clear(screen.getByTestId('local-endpoint-limit'));
    await user.type(screen.getByTestId('local-endpoint-limit'), '2');
    await user.click(screen.getByTestId('local-endpoint-save'));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')).toEqual({
        method: 'PUT',
        url: `/api/workstations/${WS}/local-endpoints`,
        body: { endpoint: '127.0.0.1:8080', maxShifts: 2, contextTokens: 16384 },
      }),
    );
  });

  it('shows a size entered by hand and the saved limit', () => {
    wrap(
      <LocalEndpoints
        w={ws(
          [ep({ probe: 'unknown', context: undefined })],
          [{ endpoint: '127.0.0.1:8080', maxShifts: 3, contextTokens: 100000 }],
        )}
        canEdit={false}
      />,
    );
    expect(screen.getByTestId('local-endpoint-size')).toHaveTextContent('100,000 tokens (entered by hand)');
    expect(screen.getByText('Shifts at once: 3')).toBeInTheDocument();
    expect(screen.queryByTestId('local-endpoint-context-warning')).toBeNull();
  });
});
