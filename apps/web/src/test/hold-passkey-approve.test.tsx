import { APPROVAL_CHALLENGE_VECTORS, approvalChallengePreimage, type DeskItemDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { WorkstationHoldDeskItem } from '../components/WorkstationHoldDeskItem.tsx';
import { approvalChallengeMatches, sha256Base64url } from '../lib/approval-challenge.ts';

/*
 * Passkey approval from the Desk: a confirmation with what is approved and the request code, and the browser signs only
 * a challenge bound to this workstation and the exact request shown.
 */
const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

const V = APPROVAL_CHALLENGE_VECTORS[0]!;
const WS = V.binding.workstationId;
const ID = V.binding.itemId;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let relayed: unknown[] = [];
let live: Array<Record<string, unknown>> = [];

const liveItem = (over: Record<string, unknown> = {}) => ({
  id: ID,
  kind: V.binding.kind,
  summary: 'write the recipe of APP',
  detail: 'recipe text, line 1\nline 2',
  commandHash: 'b'.repeat(64),
  requestHash: V.binding.requestHash,
  createdAt: '2026-12-02T10:00:00.000Z',
  expiresAt: '2026-12-03T10:00:00.000Z',
  passkey: {
    v: 2,
    challenge: V.challenge,
    nonce: V.binding.nonce,
    expiresAt: V.binding.expiresAt,
    credentialIds: ['cred-1'],
  },
  passkeyApprovable: true,
  ...over,
});

const hold = {
  id: '0192f3a0-0000-7000-8000-000000000040',
  holdId: ID,
  workstationId: WS,
  workstationName: 'Studio',
  kind: 'recipe.write',
  summary: 'write the recipe of APP',
  heldAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  online: true,
  open: true,
  closeReason: null,
  card: null,
  devopsRequestId: null,
  approveCommand: null,
  denyCommand: null,
  passkeyKind: true,
  canRelayDeny: true,
  denyRequestedAt: null,
  denyError: null,
};

beforeEach(() => {
  relayed = [];
  live = [liveItem()];
  webauthn.startAuthentication.mockReset();
  webauthn.startAuthentication.mockResolvedValue({
    rawId: 'cred-1',
    response: { authenticatorData: 'YQ', clientDataJSON: 'Yg', signature: 'Yw' },
  });
  vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === `/api/workstations/${WS}/approvals`)
        return json({ online: true, reportedAt: null, items: live, relays: [] });
      if (url === `/api/workstations/${WS}/passkeys`)
        return json({ passkeys: [], rpId: window.location.hostname, origin: window.location.origin });
      if (url === `/api/workstations/${WS}/approvals/${ID}/passkey`) {
        relayed.push(JSON.parse(String(init.body)));
        return json({ relayed: true, commandId: 'c1' }, 202);
      }
      return json({ error: { code: 'not_found', message: 'x' } }, 404);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function show() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <WorkstationHoldDeskItem
            item={
              {
                id: '0192f3a0-0000-7000-8000-000000000041',
                kind: 'alert',
                subkind: 'workstation_hold',
                status: 'open',
                title: 'Waiting',
                body: 'x',
                hold,
              } as unknown as DeskItemDto
            }
          />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('the browser side of the v2 binding', () => {
  it('hashes the shared fixed vectors to their recorded challenges', async () => {
    for (const v of APPROVAL_CHALLENGE_VECTORS)
      expect(await sha256Base64url(approvalChallengePreimage(v.binding))).toBe(v.challenge);
  });

  it('matches only for this workstation and this exact request', async () => {
    const it = liveItem() as never;
    expect(await approvalChallengeMatches(WS, it)).toBe(true);
    expect(await approvalChallengeMatches('0190a000-0000-7000-8000-0000000000ff', it)).toBe(false);
    expect(await approvalChallengeMatches(WS, liveItem({ requestHash: 'c'.repeat(64) }) as never)).toBe(
      false,
    );
    expect(
      await approvalChallengeMatches(
        WS,
        liveItem({ passkey: { ...liveItem().passkey, v: undefined } }) as never,
      ),
    ).toBe(false);
  });
});

describe('Approve with passkey on the Desk', () => {
  it('asks first, showing what is approved and the request code, then signs and relays with the request hash', async () => {
    show();
    await userEvent.click(await screen.findByTestId('hold-approve'));
    const dialog = await screen.findByTestId('hold-approve-confirm');
    expect(dialog.textContent).toContain('write the recipe of APP');
    expect(screen.getByTestId('hold-approve-detail').textContent).toContain('recipe text, line 1');
    expect(screen.getByTestId('hold-request-code').textContent).toContain(V.binding.requestHash.slice(0, 12));
    expect(screen.getByTestId('hold-request-code').textContent).toContain(
      "The computer's own Approvals page shows the same code.",
    );
    expect(webauthn.startAuthentication).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Approve with passkey' }));
    await waitFor(() => expect(relayed).toHaveLength(1));
    expect(webauthn.startAuthentication).toHaveBeenCalledWith(
      expect.objectContaining({ optionsJSON: expect.objectContaining({ challenge: V.challenge }) }),
    );
    expect(relayed[0]).toMatchObject({ credentialId: 'cred-1', requestHash: V.binding.requestHash });
  });

  it('never prompts for a challenge that is not bound to this workstation and request', async () => {
    live = [liveItem({ requestHash: 'c'.repeat(64) })];
    show();
    await userEvent.click(await screen.findByTestId('hold-approve'));
    await userEvent.click(await screen.findByRole('button', { name: 'Approve with passkey' }));
    expect((await screen.findByTestId('hold-approve-error')).textContent).toContain(
      'not bound to this computer',
    );
    expect(webauthn.startAuthentication).not.toHaveBeenCalled();
    expect(relayed).toHaveLength(0);
  });
});
