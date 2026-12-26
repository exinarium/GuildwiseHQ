import type { CopyAddressDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CopyAddressFrame,
  CopyAddressTile,
  StarterCopyAddress,
} from '../components/copy-address/CopyAddress.tsx';
import { ToastProvider } from '../components/ui.tsx';

const ID = '0192f3a0-0000-7000-8000-000000000001';
const addr = (over: Partial<CopyAddressDto> = {}): CopyAddressDto => ({
  id: ID,
  projectId: '0192f3a0-0000-7000-8000-000000000002',
  kind: 'starter',
  card: null,
  url: 'https://paw-test-sams-pc-k3f9.guildwise.run',
  host: 'paw-test-sams-pc-k3f9.guildwise.run',
  computerName: "Sam's PC",
  state: 'running',
  failure: null,
  canRetry: false,
  updatedAt: '2026-12-17T10:00:00.000Z',
  ...over,
});

const wrap = (ui: React.ReactNode) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
};

afterEach(() => vi.restoreAllMocks());

describe('CopyAddressFrame', () => {
  it('draws nothing without an address, or while no copy was started', () => {
    wrap(<CopyAddressFrame address={undefined} projectName="Paw" />);
    expect(screen.queryByTestId('copy-address-frame')).toBeNull();
    wrap(<CopyAddressFrame address={addr({ state: 'empty' })} projectName="Paw" />);
    expect(screen.queryByTestId('copy-address-frame')).toBeNull();
  });

  it('running: the address is a link that opens in a new tab, with the np-08 words and a Copy action', async () => {
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    wrap(<CopyAddressFrame address={addr()} projectName="Paw" />);
    const link = screen.getByTestId('copy-address-link');
    expect(link).toHaveAttribute('href', 'https://paw-test-sams-pc-k3f9.guildwise.run');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(screen.getByText('Paw')).toBeInTheDocument();
    expect(screen.getByText('Your starter app is running. The team builds from here.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(write).toHaveBeenCalledWith('https://paw-test-sams-pc-k3f9.guildwise.run');
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('waiting: the step words, no link and no Copy', () => {
    wrap(<CopyAddressFrame address={addr({ state: 'waiting' })} projectName="Paw" />);
    expect(screen.getByText('Start a test copy')).toBeInTheDocument();
    expect(screen.getByText("Runs on Sam's PC, only you can open it")).toBeInTheDocument();
    expect(screen.queryByTestId('copy-address-link')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
  });

  it('failed: the plain reason and Try again for the starter; none for a card copy', async () => {
    const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(addr({ state: 'running' })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    wrap(
      <CopyAddressFrame
        address={addr({
          state: 'failed',
          failure: { code: 'copy_failed', detail: 'port busy' },
          canRetry: true,
        })}
        projectName="Paw"
      />,
    );
    expect(screen.getByTestId('copy-address-failure')).toHaveTextContent(
      'The test copy did not start. port busy',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(String(post.mock.calls[0]?.[0])).toContain(`/copy-addresses/${ID}/retry`);
  });

  it('failed without a retry offers no Try again, and says computer, not workstation', () => {
    wrap(
      <CopyAddressFrame
        address={addr({ state: 'failed', failure: { code: 'computer_offline', detail: null } })}
        projectName="Paw"
      />,
    );
    expect(screen.getByTestId('copy-address-failure')).toHaveTextContent(
      "Sam's PC is offline, so the address cannot reach the test copy.",
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

describe('CopyAddressTile', () => {
  it('shows Test copy, Open it and Try the change only while the copy runs', () => {
    const card = { id: '0192f3a0-0000-7000-8000-0000000000c1', ref: 'PAW-12' };
    wrap(<CopyAddressTile address={addr({ kind: 'card', card })} />);
    expect(screen.getByText('Test copy')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open it' })).toHaveAttribute(
      'href',
      'https://paw-test-sams-pc-k3f9.guildwise.run',
    );
    expect(screen.getByText('Try the change')).toBeInTheDocument();
  });

  it('is not drawn for starting, failed, empty or missing addresses', () => {
    for (const state of ['waiting', 'failed', 'empty'] as const) {
      const { unmount } = wrap(<CopyAddressTile address={addr({ state })} />);
      expect(screen.queryByTestId('copy-address-tile')).toBeNull();
      unmount();
    }
    wrap(<CopyAddressTile address={undefined} />);
    expect(screen.queryByTestId('copy-address-tile')).toBeNull();
  });
});

describe('who asks for an address', () => {
  const seeded = (role: string | null) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me'], role ? { activeOrg: { role } } : null);
    return qc;
  };
  const project = '0192f3a0-0000-7000-8000-000000000002';

  it('asks only when the signed-in user is the owner', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify([addr()]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    render(
      <QueryClientProvider client={seeded('member')}>
        <ToastProvider>
          <StarterCopyAddress projectId={project} projectName="Paw" />
        </ToastProvider>
      </QueryClientProvider>,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('copy-address-frame')).toBeNull();
  });

  it('shows the starter frame for the owner', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify([addr()]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    render(
      <QueryClientProvider client={seeded('owner')}>
        <ToastProvider>
          <StarterCopyAddress projectId={project} projectName="Paw" />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId('copy-address-frame')).toHaveAttribute('data-state', 'running');
  });

  it('shows nothing when the server refuses (403)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ code: 'forbidden', message: 'no' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );
    render(
      <QueryClientProvider client={seeded('owner')}>
        <ToastProvider>
          <StarterCopyAddress projectId={project} projectName="Paw" />
        </ToastProvider>
      </QueryClientProvider>,
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId('copy-address-frame')).toBeNull();
  });
});
