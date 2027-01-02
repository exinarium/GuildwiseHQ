import type { DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { ToolDeskItem } from '../pages/Desk.tsx';

/*
 * A tool that needs the computer: the tool item is the one place to answer it. For the computer's owner it carries the
 * approve command, the passkey button and Not now; for anyone else it says who can approve it.
 */
const WS = '0192f3a0-0000-7000-8000-000000000050';
const HOLD = 'holdgo01';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const hold = {
  id: '0192f3a0-0000-7000-8000-000000000051',
  holdId: HOLD,
  workstationId: WS,
  workstationName: 'Setup Box',
  kind: 'tool.approve',
  kindLabel: 'Install a tool',
  summary: 'install Go 1.25 for the project',
  heldAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  online: true,
  open: true,
  closeReason: null,
  card: null,
  devopsRequestId: null,
  approveCommand: `guildwise-runner approve ${HOLD}`,
  denyCommand: null,
  passkeyKind: true,
  canRelayDeny: true,
  denyRequestedAt: null,
  denyError: null,
};

beforeEach(() => {
  vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === `/api/workstations/${WS}/approvals`)
        return json({
          online: true,
          reportedAt: null,
          relays: [],
          items: [
            {
              id: HOLD,
              kind: 'tool.approve',
              summary: 'install Go 1.25 for the project',
              commandHash: 'b'.repeat(64),
              requestHash: 'c'.repeat(64),
              createdAt: '2026-12-29T10:00:00.000Z',
              expiresAt: '2026-12-30T10:00:00.000Z',
              passkey: {
                v: 2,
                challenge: 'x',
                nonce: 'n'.repeat(22),
                expiresAt: '2026-12-29T10:05:00.000Z',
                credentialIds: ['cred-1'],
              },
              passkeyApprovable: true,
            },
          ],
        });
      if (url === `/api/workstations/${WS}/passkeys`)
        return json({ passkeys: [], rpId: window.location.hostname, origin: window.location.origin });
      return json({ error: { code: 'not_found', message: 'x' } }, 404);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const item = (over: Record<string, unknown> = {}) =>
  ({
    id: '0192f3a0-0000-7000-8000-000000000052',
    kind: 'tool',
    subkind: 'off_list',
    title: 'Install Go 1.25 on Setup Box',
    body: 'Ada needs it. Not on the trusted list, 70 MB.',
    status: 'open',
    canAnswer: true,
    data: { onList: false, needsPasskey: true, workstationName: 'Setup Box' },
    ...over,
  }) as unknown as DeskItemDto;

function show(i: DeskItemDto) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <ToolDeskItem item={i} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('the tool item of a tool that needs the computer', () => {
  it("for the computer's owner: the approve command, the passkey button and Not now, no dead Approve", async () => {
    show(item({ hold }));
    expect(screen.getByTestId('desk-tool-hold')).toBeInTheDocument();
    expect(screen.getByTestId('desk-tool-level')).toHaveTextContent('Approve it on Setup Box');
    expect(screen.getByTestId('hold-approve-command')).toHaveTextContent(`guildwise-runner approve ${HOLD}`);
    expect(await screen.findByTestId('hold-approve')).toHaveTextContent('Approve with passkey');
    expect(screen.getByRole('button', { name: 'Not now' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('for anyone else: says whose computer can approve it, Approve stays off, Not now works', () => {
    show(item());
    expect(screen.queryByTestId('desk-tool-hold')).toBeNull();
    expect(screen.getByTestId('desk-tool-level')).toHaveTextContent(
      'Only the person whose computer it is can approve it, on Setup Box.',
    );
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Not now' })).toBeEnabled();
  });

  it('a hold that already ended shows the item as before', () => {
    show(item({ hold: { ...hold, open: false } }));
    expect(screen.queryByTestId('desk-tool-hold')).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });
});
