import { defaultPushPreferences, parsePhonePairingPayload } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const webauthn = vi.hoisted(() => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

import { meKey } from '../api/queries/auth.ts';
import { ToastProvider } from '../components/ui.tsx';
import { DEVICE_WORDS } from '../lib/device-words.ts';
import { Devices } from '../pages/settings/Devices.tsx';

const W = DEVICE_WORDS.phoneApp;
const json = (b: unknown, status = 200) =>
  new Response(b === undefined ? null : JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const KEY = '0192f3a0-0000-7000-8000-0000000000e1';
const PAIRING = '0192f3a0-0000-7000-8000-0000000000e2';
const CHALLENGE = '0192f3a0-0000-7000-8000-0000000000e3';
const ORG = '0192f3a0-0000-7000-8000-0000000000e4';
const BASE = 'https://host.example.com/guildwise';
const CODE = `gwmp_${'c'.repeat(32)}`;
const QR = `guildwise://pair?v=1&base=${encodeURIComponent(BASE)}&code=${CODE}`;

const phone = (over: Record<string, unknown> = {}) => ({
  id: KEY,
  label: "Sam's iPhone",
  platform: 'ios',
  organization: { id: ORG, name: 'Acme' },
  createdAt: '2026-12-01T10:00:00.000Z',
  lastUsedAt: '2026-12-20T10:00:00.000Z',
  expiresAt: '2027-01-19T10:00:00.000Z',
  state: 'active',
  ...over,
});

let calls: Array<{ method: string; url: string; body?: any }>;
let phones: Array<Record<string, unknown>>;
let pairingState: string;

beforeEach(() => {
  calls = [];
  phones = [];
  pairingState = 'waiting';
  webauthn.startAuthentication.mockReset();
  webauthn.startAuthentication.mockResolvedValue({
    id: 'cred1',
    response: { authenticatorData: 'ad', clientDataJSON: 'cd', signature: 'sig', userHandle: 'uh' },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url === '/api/push/config') return json({ enabled: true, publicKey: 'BAAA' });
      if (url === '/api/push/subscriptions' && method === 'GET')
        return json({ devices: [], signInPasskeys: [], watchKeys: [] });
      if (url === '/api/devices/phone-keys' && method === 'GET') return json({ phones });
      if (url === '/api/devices/phone-keys/options')
        return json({ challengeId: CHALLENGE, options: { challenge: 'abc' } });
      if (url === '/api/devices/phone-keys/pairings' && method === 'POST')
        return json(
          { pairingId: PAIRING, base: BASE, code: CODE, qr: QR, expiresAt: '2027-01-01T10:05:00.000Z' },
          201,
        );
      if (url === `/api/devices/phone-keys/pairings/${PAIRING}` && method === 'GET') {
        if (pairingState === 'paired') {
          phones = [phone({ lastUsedAt: null })];
          return json({ state: 'paired', phone: phones[0] });
        }
        return json({ state: pairingState });
      }
      if (url === `/api/devices/phone-keys/pairings/${PAIRING}` && method === 'DELETE')
        return new Response(null, { status: 204 });
      if (url === `/api/devices/phone-keys/${KEY}` && method === 'DELETE') {
        phones = [];
        return new Response(null, { status: 204 });
      }
      if (url === '/api/push/answer-setting')
        return json({ enabled: true, explicit: null, phoneAdded: true, wristPolicy: 'routine' });
      if (url === '/api/push/preferences') return json(defaultPushPreferences());
      return json({});
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderPage(ceoName: string | null = null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (ceoName)
    qc.setQueryData(meKey, {
      user: { id: KEY },
      activeOrg: { id: ORG, role: 'owner', features: {}, ceoName },
    });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>
          <Devices />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('Settings > Phones and watches: the Guildwise app on a phone', () => {
  it("names the organization's CEO in its text", async () => {
    renderPage('Iris');
    const panel = await screen.findByTestId('phone-app');
    expect(within(panel).getByText(W.sub('Iris'))).toBeInTheDocument();
    expect(within(panel).queryByText(/\bAda\b/)).toBeNull();
  });

  it('falls back to Ada when the organization named no CEO', async () => {
    renderPage();
    const panel = await screen.findByTestId('phone-app');
    expect(within(panel).getByText(W.sub('Ada'))).toBeInTheDocument();
  });

  it('asks for a passkey before it shows the QR code, then waits until the phone has paired', async () => {
    renderPage();
    await userEvent.click(await screen.findByTestId('phone-app-add'));
    const sheet = await screen.findByTestId('phone-app-sheet');
    // no code before the passkey check
    expect(within(sheet).queryByTestId('phone-app-qr')).toBeNull();
    expect(calls.some((c) => c.url === '/api/devices/phone-keys/pairings')).toBe(false);
    await userEvent.click(within(sheet).getByTestId('phone-app-confirm'));
    const qr = await within(sheet).findByTestId('phone-app-qr');
    expect(webauthn.startAuthentication).toHaveBeenCalledTimes(1);
    const made = calls.find((c) => c.url === '/api/devices/phone-keys/pairings' && c.method === 'POST');
    expect(made?.body).toMatchObject({ challengeId: CHALLENGE, credential: { id: 'cred1' } });
    expect(within(qr).getByRole('img', { name: W.qrLabel })).toBeTruthy();
    expect(within(qr).getByTestId('phone-app-code')).toHaveTextContent(CODE);
    // the server address keeps its path
    expect(qr).toHaveTextContent(W.address(BASE));
    expect(parsePhonePairingPayload(QR)).toEqual({ base: BASE, code: CODE });
    expect(within(sheet).getByTestId('phone-app-waiting')).toHaveTextContent(W.waiting);
    pairingState = 'paired';
    expect(await within(sheet).findByTestId('phone-app-paired', {}, { timeout: 4000 })).toHaveTextContent(
      W.paired("Sam's iPhone"),
    );
    expect(within(sheet).queryByTestId('phone-app-qr')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('phone-app-row')).toHaveTextContent("Sam's iPhone"));
  });

  it('a refused passkey shows why and makes no code', async () => {
    webauthn.startAuthentication.mockRejectedValue(new Error('The passkey prompt was cancelled.'));
    renderPage();
    await userEvent.click(await screen.findByTestId('phone-app-add'));
    await userEvent.click(await screen.findByTestId('phone-app-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('cancelled');
    expect(calls.some((c) => c.url === '/api/devices/phone-keys/pairings')).toBe(false);
    expect(screen.queryByTestId('phone-app-qr')).toBeNull();
  });

  it('closing the sheet ends an unused code', async () => {
    renderPage();
    await userEvent.click(await screen.findByTestId('phone-app-add'));
    await userEvent.click(await screen.findByTestId('phone-app-confirm'));
    await screen.findByTestId('phone-app-qr');
    await userEvent.click(screen.getByRole('button', { name: W.done }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.method === 'DELETE' && c.url === `/api/devices/phone-keys/pairings/${PAIRING}`),
      ).toBe(true),
    );
  });

  it('lists the phones with name, organization and last use', async () => {
    phones = [phone(), phone({ id: PAIRING, label: 'Old phone', lastUsedAt: null, state: 'expired' })];
    renderPage();
    const rows = await screen.findAllByTestId('phone-app-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(W.row("Sam's iPhone", 'Acme'));
    expect(within(rows[0] as HTMLElement).getByTestId('phone-app-used')).toHaveTextContent(
      W.lastUsed(new Date('2026-12-20T10:00:00.000Z').toLocaleDateString()),
    );
    expect(within(rows[1] as HTMLElement).getByTestId('phone-app-used')).toHaveTextContent(W.neverUsed);
    expect(within(rows[1] as HTMLElement).getByTestId('phone-app-ended')).toHaveTextContent(W.ended);
  });

  it('removes a phone after a confirm, with no passkey; the list updates', async () => {
    phones = [phone()];
    renderPage();
    const row = await screen.findByTestId('phone-app-row');
    await userEvent.click(within(row).getByTestId('phone-app-remove'));
    await userEvent.click(await screen.findByRole('button', { name: W.remove }));
    await waitFor(() => expect(screen.queryByTestId('phone-app-row')).toBeNull());
    expect(calls.some((c) => c.method === 'DELETE' && c.url === `/api/devices/phone-keys/${KEY}`)).toBe(true);
    expect(webauthn.startAuthentication).not.toHaveBeenCalled();
  });
});
