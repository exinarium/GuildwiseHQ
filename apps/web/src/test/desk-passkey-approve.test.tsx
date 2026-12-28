import type { DeskPasskeyAssertion } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.ts';
import { PasskeyApprove } from '../components/desk/PasskeyApprove.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { PASSKEY_WORDS, passkeyMethodLabel, passkeySheetTitle } from '../lib/passkey-words.ts';

/*
 * Passkey approval of a merge or a release on the Desk: the drawn words, the empty state (no password or code instead), the
 * waiting, cancelled, failed and stale states, and the order that keeps iOS happy (the passkey is asked for straight from
 * the tap, with the challenge already in memory).
 */
const webauthn = vi.hoisted(() => ({
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
  WebAuthnAbortService: { cancelCeremony: vi.fn() },
}));
vi.mock('@simplewebauthn/browser', () => webauthn);

const ITEM = '0192f3a0-0000-7000-8000-000000000041';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let passkeys: unknown[] = [];
let challengeCalls = 0;
let order: string[] = [];
let challengeBody: unknown = null;

const challenge = (label: string | null = 'c41d07b') => ({
  challengeId: '0192f3a0-0000-7000-8000-0000000000c1',
  challenge: 'Y2hhbGxlbmdl',
  rpId: 'localhost',
  allowCredentials: ['cred-1'],
  timeoutMs: 120000,
  expiresAt: new Date(Date.now() + 180_000).toISOString(),
  versionHash: 'a'.repeat(64),
  versionLabel: label,
});

beforeEach(() => {
  passkeys = [
    { id: '1', name: 'Key', workstationId: 'w1', workstationName: 'Mac', createdAt: '2026-12-16T10:00:00Z' },
  ];
  challengeCalls = 0;
  order = [];
  challengeBody = null;
  webauthn.startAuthentication.mockReset();
  webauthn.startAuthentication.mockImplementation(async () => {
    order.push('prompt');
    return { rawId: 'cred-1', response: { authenticatorData: 'YQ', clientDataJSON: 'Yg', signature: 'Yw' } };
  });
  vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === '/api/me/approval-passkeys') return json({ passkeys });
      if (url === '/api/workstations') return json({ workstations: [{ id: 'w1', name: 'Mac' }] });
      if (url === `/api/desk/${ITEM}/passkey/challenge`) {
        challengeCalls += 1;
        order.push('challenge');
        challengeBody = JSON.parse(String(init.body));
        return json(challenge());
      }
      return json({ error: { code: 'not_found', message: 'x' } }, 404);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function show(submit: (a: DeskPasskeyAssertion) => Promise<unknown>, extra: Record<string, unknown> = {}) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <PasskeyApprove
            itemId={ITEM}
            title="Merge TST-5"
            label={PASSKEY_WORDS.approveMerge}
            versionLabel="c41d07b"
            submit={submit}
            {...extra}
          />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('the words', () => {
  it('uses the drawn words as written', () => {
    expect(PASSKEY_WORDS.approveMerge).toBe('Approve with passkey');
    expect(PASSKEY_WORDS.approveRelease).toBe('Release with passkey');
    expect(PASSKEY_WORDS.exactVersion('c41d07b')).toBe('You approve exactly version c41d07b');
    expect(PASSKEY_WORDS.withVersion('Merge TST-5', 'c41d07b')).toBe(
      'Merge TST-5, version c41d07b. Your passkey signs this exact version.',
    );
    expect(PASSKEY_WORDS.withoutVersion('Merge TST-5')).toBe(
      'Merge TST-5. Your passkey signs this exact request.',
    );
    expect(PASSKEY_WORDS.useButton).toBe('Use passkey');
    expect(PASSKEY_WORDS.emptyTitle).toBe('Needs your passkey');
    expect(PASSKEY_WORDS.approved('Rex')).toBe('Approved. Rex carries on.');
  });

  it('names the passkey after the device', () => {
    expect(
      passkeySheetTitle(passkeyMethodLabel({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' })),
    ).toBe('Face ID to approve');
    expect(passkeyMethodLabel({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile' })).toBe(
      'Fingerprint',
    );
    expect(passkeyMethodLabel({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64)' })).toBe('Windows Hello');
    expect(passkeyMethodLabel({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe(
      'Touch ID',
    );
    expect(passkeyMethodLabel({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe('Passkey');
  });
});

describe('Approve with passkey', () => {
  it('shows the empty state with a way to add a passkey, and no approve button, when there is none', async () => {
    passkeys = [];
    show(async () => undefined);
    expect(await screen.findByText('Needs your passkey')).toBeTruthy();
    expect(screen.getByText(PASSKEY_WORDS.emptyText)).toBeTruthy();
    const link = await screen.findByRole('link', { name: 'Add a passkey' });
    await waitFor(() => expect(link.getAttribute('href')).toBe('/settings/computers/w1/approvals'));
    expect(screen.queryByRole('button', { name: 'Approve with passkey' })).toBeNull();
  });

  it('asks for the exact version, then the passkey straight from the tap, and approves with the assertion', async () => {
    const submit = vi.fn(async () => undefined);
    show(submit);
    expect(await screen.findByText('You approve exactly version c41d07b')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Approve with passkey' }));
    // the sheet: the title of the device, the sentence of the version, the round button
    expect(await screen.findByText(/version c41d07b\. Your passkey signs this exact version\./)).toBeTruthy();
    const use = await screen.findByRole('button', { name: 'Use passkey' });
    await waitFor(() => expect((use as HTMLButtonElement).disabled).toBe(false));
    expect(order).toEqual(['challenge']);
    await userEvent.click(use);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    // the challenge was fetched when the sheet opened, never between the tap and the prompt
    expect(order).toEqual(['challenge', 'prompt']);
    expect(webauthn.startAuthentication.mock.calls[0]?.[0].optionsJSON).toMatchObject({
      challenge: 'Y2hhbGxlbmdl',
      userVerification: 'required',
      allowCredentials: [{ id: 'cred-1', type: 'public-key' }],
    });
    expect((submit.mock.calls[0] as unknown[] | undefined)?.[0]).toMatchObject({
      challengeId: '0192f3a0-0000-7000-8000-0000000000c1',
      credentialId: 'cred-1',
      authenticatorData: 'YQ',
      clientDataJSON: 'Yg',
      signature: 'Yw',
    });
    expect(await screen.findByText('Approved.')).toBeTruthy();
    // there is no password or code anywhere
    expect(screen.queryByText(/password|code/i)).toBeNull();
  });

  it('sends the chosen release with the challenge request', async () => {
    show(async () => undefined, {
      release: { version: '1.4.0', components: [], factsHeadSha: 'a'.repeat(40) },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Approve with passkey' }));
    await screen.findByRole('button', { name: 'Use passkey' });
    expect(challengeBody).toMatchObject({ release: { version: '1.4.0' } });
  });

  it('says cancelled, leaves the item pending, and Try again reuses the same prompt', async () => {
    const submit = vi.fn(async () => undefined);
    webauthn.startAuthentication.mockRejectedValueOnce(
      Object.assign(new Error('x'), { name: 'NotAllowedError' }),
    );
    show(submit);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve with passkey' }));
    const use = await screen.findByRole('button', { name: 'Use passkey' });
    await waitFor(() => expect((use as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(use);
    expect(await screen.findByText(PASSKEY_WORDS.cancelled)).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Use passkey' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(challengeCalls).toBe(1);
  });

  it('says failed with the server reason and fetches a new prompt on Try again', async () => {
    const submit = vi
      .fn<(a: DeskPasskeyAssertion) => Promise<unknown>>()
      .mockRejectedValueOnce(new ApiError(400, 'passkey_invalid', 'the passkey could not approve this'))
      .mockResolvedValue(undefined);
    show(submit);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve with passkey' }));
    const use = await screen.findByRole('button', { name: 'Use passkey' });
    await waitFor(() => expect((use as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(use);
    expect(await screen.findByText(PASSKEY_WORDS.failed)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Add a passkey' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    // the spent prompt is replaced
    await waitFor(() => expect(challengeCalls).toBe(2));
    const again = await screen.findByRole('button', { name: 'Use passkey' });
    await waitFor(() => expect((again as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(again);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  });

  it('shows the stale state with the new version when the item changed after the prompt', async () => {
    const onStale = vi.fn();
    const submit = vi.fn(async () => {
      throw new ApiError(409, 'approval_stale', 'x', { versionLabel: 'f00ba12' });
    });
    show(submit, { onStale });
    await userEvent.click(await screen.findByRole('button', { name: 'Approve with passkey' }));
    const use = await screen.findByRole('button', { name: 'Use passkey' });
    await waitFor(() => expect((use as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(use);
    expect(
      await screen.findByText(
        'This changed after you opened it, so nothing was approved. Look at version f00ba12 and approve again.',
      ),
    ).toBeTruthy();
    expect(onStale).toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Look again' }));
    await waitFor(() => expect(screen.queryByText(/This changed after you opened it/)).toBeNull());
  });
});
