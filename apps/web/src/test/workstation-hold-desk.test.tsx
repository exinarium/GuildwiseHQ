import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MorePagesPanel } from '../components/settings/MorePagesPanel.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { WorkstationHoldDeskItem } from '../components/WorkstationHoldDeskItem.tsx';

/*
 * A24: the Desk item of a hold on a workstation. It shows what is asked, for which card, on which workstation and since
 * when; Deny is relayed; Approve exists only for a passkey kind with a live challenge; the approvals page is always there.
 */
const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

const WS = '0192f3a0-0000-7000-8000-000000000010';
const CARD = '0192f3a0-0000-7000-8000-000000000030';
const REQ = '0192f3a0-0000-7000-8000-000000000050';
const CLI = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const calls: Array<[string, string]> = [];
let live: Array<Record<string, unknown>> = [];

const hold = (over: Record<string, unknown> = {}) => ({
  id: '0192f3a0-0000-7000-8000-000000000040',
  holdId: 'abcdef1234',
  workstationId: WS,
  workstationName: 'Studio',
  kind: 'devops.task',
  summary: 'DevOps: install the toolchain',
  heldAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  expiresAt: new Date(Date.now() + 20 * 3_600_000).toISOString(),
  online: true,
  open: true,
  closeReason: null,
  card: { id: CARD, ref: 'TOY-4', title: 'Billing' },
  devopsRequestId: null,
  approveCommand: `${CLI} approve abcdef1234`,
  denyCommand: `${CLI} deny abcdef1234`,
  passkeyKind: false,
  canRelayDeny: true,
  denyRequestedAt: null,
  denyError: null,
  ...over,
});
const item = (h: Record<string, unknown>): DeskItemDto =>
  ({
    id: '0192f3a0-0000-7000-8000-000000000041',
    kind: 'alert',
    subkind: 'workstation_hold',
    status: 'open',
    title: 'Waiting for your approval on Studio',
    body: 'x',
    hold: h,
  }) as unknown as DeskItemDto;

beforeEach(() => {
  calls.length = 0;
  live = [];
  vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push([method, url]);
      if (url === `/api/workstations/${WS}/approvals`)
        return json({ online: true, reportedAt: null, items: live, relays: [] });
      if (url === `/api/devops/requests/${REQ}`)
        return json({
          request: {
            id: REQ,
            summary: 'x',
            status: 'needs_approval',
            actions: { cancel: true, retry: false, retryBlocked: null },
          },
        });
      if (url === `/api/workstations/${WS}/passkeys`)
        return json({ passkeys: [], rpId: window.location.hostname, origin: window.location.origin });
      if (url === `/api/workstations/${WS}/approvals/abcdef1234/deny`)
        return json({ relayed: true, commandId: 'c1' }, 202);
      return json({ error: { code: 'not_found', message: `unexpected ${method} ${url}` } }, 404);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function show(h: Record<string, unknown>) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <WorkstationHoldDeskItem item={item(h)} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('the hold Desk item', () => {
  it('shows what is asked, the card and workstation links, how long it waits and the local command', () => {
    show(hold());
    expect(screen.getByTestId('hold-summary').textContent).toBe('DevOps: install the toolchain');
    const card = within(screen.getByTestId('hold-for')).getByRole('link', { name: 'TOY-4' });
    expect(card.getAttribute('href')).toBe(`/cards/${CARD}`);
    expect(screen.getByTestId('hold-workstation').getAttribute('href')).toBe(
      `/settings/computers?open=${WS}`,
    );
    expect(screen.getByTestId('hold-age').textContent).toBe('waiting 3 h');
    expect(screen.getByTestId('hold-approve-command-text').textContent).toBe(`${CLI} approve abcdef1234`);
    expect(screen.getByTestId('hold-open-approvals').getAttribute('href')).toBe(
      `/settings/computers/${WS}/approvals`,
    );
  });

  it('offers Cancel request for a held DevOps request and none for another hold', async () => {
    show(hold({ devopsRequestId: REQ }));
    expect(await screen.findByTestId(`devops-cancel-${REQ}`)).toBeTruthy();
  });

  it('offers Cancel request for a DevOps request waiting in a grouped hold', async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <MemoryRouter>
            <WorkstationHoldDeskItem
              item={
                {
                  ...item(hold({ kind: 'group', card: null })),
                  data: {
                    actions: ['install Chromium', 'DevOps task'],
                    ranWithout: [],
                    devopsRequestIds: [REQ],
                  },
                } as DeskItemDto
              }
            />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('hold-group-steps')).toBeTruthy();
    expect(await screen.findByTestId(`devops-cancel-${REQ}`)).toBeTruthy();
    expect(screen.getAllByTestId(`devops-actions-${REQ}`)).toHaveLength(1);
  });

  it('offers no Cancel request on a hold that is not a DevOps request', () => {
    show(hold());
    expect(screen.queryByTestId(`devops-cancel-${REQ}`)).toBeNull();
  });

  it('offers no Approve for a kind a passkey may not approve, only Deny and the approvals page', () => {
    show(hold());
    expect(screen.queryByTestId('hold-approve')).toBeNull();
    expect(screen.getByTestId('hold-deny')).toBeTruthy();
  });

  it('offers Approve with passkey only when the live list has a usable challenge for it', async () => {
    live = [
      {
        id: 'abcdef1234',
        kind: 'recipe.write',
        summary: 's',
        commandHash: 'a'.repeat(64),
        createdAt: '2026-11-21T09:59:00.000Z',
        expiresAt: '2026-11-22T09:59:00.000Z',
        passkeyApprovable: true,
      },
    ];
    show(hold({ kind: 'recipe.write', passkeyKind: true }));
    expect(await screen.findByTestId('hold-approve')).toBeTruthy();
  });

  it('keeps Approve away from a passkey kind without a challenge (no trusted passkey)', async () => {
    live = [
      {
        id: 'abcdef1234',
        kind: 'recipe.write',
        summary: 's',
        commandHash: 'a'.repeat(64),
        createdAt: '2026-11-21T09:59:00.000Z',
        expiresAt: '2026-11-22T09:59:00.000Z',
        passkeyApprovable: false,
      },
    ];
    show(hold({ kind: 'recipe.write', passkeyKind: true }));
    await waitFor(() => expect(calls.some(([, u]) => u.endsWith('/approvals'))).toBe(true));
    expect(screen.queryByTestId('hold-approve')).toBeNull();
  });

  it('Deny asks first and then posts the refusal to the relay route', async () => {
    show(hold());
    await userEvent.click(screen.getByTestId('hold-deny'));
    expect(calls.some(([m, u]) => m === 'POST' && u.endsWith('/deny'))).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: 'Deny' }));
    await waitFor(() =>
      expect(calls).toContainEqual(['POST', `/api/workstations/${WS}/approvals/abcdef1234/deny`]),
    );
  });

  it('when the refusal cannot be relayed (offline), the dialog gives the local deny command and posts nothing', async () => {
    show(hold({ online: false, canRelayDeny: false }));
    expect(screen.getByTestId('hold-offline').textContent).toContain('Workstation offline');
    await userEvent.click(screen.getByTestId('hold-deny'));
    expect((await screen.findByTestId('hold-deny-command-text')).textContent).toBe(`${CLI} deny abcdef1234`);
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(calls.some(([m]) => m === 'POST')).toBe(false);
  });

  it('shows the pending refusal and an error from the runner', () => {
    show(hold({ denyRequestedAt: new Date().toISOString(), denyError: 'no such held item' }));
    expect(screen.getByTestId('hold-deny-sent').textContent).toContain('Refusal sent to Studio');
    expect(screen.getByTestId('hold-deny-error').textContent).toBe('no such held item');
    expect((screen.getByTestId('hold-deny') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('the Computers badge (holds) on Settings > More pages', () => {
  const panel = (count: number | undefined) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        const body =
          u === '/api/auth/me'
            ? { user: { id: 'u' }, activeOrg: { id: 'o', role: 'owner', features: {} } }
            : u.startsWith('/api/desk')
              ? { items: [], counts: { open: 0, blocking: 0, urgent: 0, workstationHolds: count } }
              : u.startsWith('/api/projects')
                ? { projects: [] }
                : {};
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    return render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <MorePagesPanel />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };
  afterEach(() => vi.unstubAllGlobals());

  it('shows the number of holds waiting on the Computers link', async () => {
    panel(3);
    const link = await screen.findByTestId('settings-link-workstations');
    expect(link).toHaveAttribute('href', '/settings/computers');
    expect(link).toHaveTextContent(/^Computers/);
    expect((await within(link).findByTestId('workstations-badge')).textContent).toBe('3');
    expect(within(link).getByTestId('workstations-badge')).toHaveAttribute(
      'title',
      '3 waiting for your approval',
    );
  });

  it('is hidden at 0 and when the count is absent', async () => {
    const first = panel(0);
    await screen.findByTestId('settings-link-workstations');
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('workstations-badge')).toBeNull();
    first.unmount();
    panel(undefined);
    await screen.findByTestId('settings-link-workstations');
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('workstations-badge')).toBeNull();
  });
});
