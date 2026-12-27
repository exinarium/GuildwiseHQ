import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const webauthn = vi.hoisted(() => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);
const pwa = vi.hoisted(() => ({ standalone: false, canInstall: true, install: vi.fn() }));
vi.mock('../lib/pwa.ts', () => ({
  isStandalone: () => pwa.standalone,
  isIos: () => false,
  useInstallPrompt: () => ({ canInstall: pwa.canInstall && !pwa.standalone, install: pwa.install }),
}));

import { ToastProvider } from '../components/ui.tsx';
import { DEVICE_WORDS as W } from '../lib/device-words.ts';
import { Pair, resetPairToken } from '../pages/Pair.tsx';
import { StartDevices } from '../pages/StartDevices.tsx';

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

const TOKEN = 'T'.repeat(43);
const PAIRING = '0192f3a0-0000-7000-8000-0000000000b1';
let calls: Array<{ method: string; url: string; body?: any }>;
let completeStatus: number;
let states: string[];
let created: number;

const phone = {
  id: '0192f3a0-0000-7000-8000-0000000000a1',
  label: 'Pieter’s phone',
  endpoint: 'https://push.example.com/abc',
  createdAt: '2026-10-01T10:00:00.000Z',
  lastSuccessAt: null,
  lastFailureAt: null,
  failureCount: 0,
  kind: 'phone',
  passkey: true,
  mayDecide: 'routine',
};

beforeEach(() => {
  calls = [];
  completeStatus = 200;
  states = ['waiting'];
  created = 0;
  pwa.standalone = false;
  pwa.canInstall = true;
  resetPairToken();
  webauthn.startRegistration.mockResolvedValue({ id: 'cred', response: {} });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url === '/api/pair/options') return json({ options: { challenge: 'c' }, state: 's' });
      if (url === '/api/pair/complete')
        return completeStatus === 200
          ? json({ ok: true, name: 'Pieter’s phone' })
          : json({ error: { code: 'pairing_used', message: 'used' } }, completeStatus);
      if (url === '/api/devices/pairings') {
        created += 1;
        return json(
          { id: PAIRING, url: `http://localhost/pair#${TOKEN}`, expiresAt: '2026-12-17T10:05:00.000Z' },
          201,
        );
      }
      if (url === `/api/devices/pairings/${PAIRING}`) {
        const state = states.length > 1 ? (states.shift() as string) : (states[0] as string);
        return json(state === 'connected' ? { state, device: phone } : { state });
      }
      if (url === '/api/push/config') return json({ enabled: true, publicKey: 'BAAA' });
      if (url === '/api/push/subscriptions') return json({ devices: [] });
      if (url === '/api/push/answer-setting')
        return json({ enabled: true, explicit: null, phoneAdded: false, wristPolicy: 'routine' });
      return json({});
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function renderIn(el: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>{el}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('the phone side (/pair)', () => {
  it('drops the token from the address bar, makes a passkey and offers the install', async () => {
    window.history.replaceState(null, '', `/pair#${TOKEN}`);
    renderIn(<Pair />);
    expect(window.location.hash).toBe('');
    expect(screen.getByText(W.scanHint)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: W.usePasskey }));
    await screen.findByText(W.connected('Pieter’s phone'));
    expect(calls.find((c) => c.url === '/api/pair/complete')?.body).toMatchObject({
      token: TOKEN,
      state: 's',
    });
    expect(screen.getByTestId('pair-install')).toBeTruthy();
    expect(screen.getByRole('button', { name: W.allowNotifications })).toBeTruthy();
  });

  it('does not offer the install in the installed app', async () => {
    pwa.standalone = true;
    window.history.replaceState(null, '', `/pair#${TOKEN}`);
    renderIn(<Pair />);
    await userEvent.click(screen.getByRole('button', { name: W.usePasskey }));
    await screen.findByTestId('pair-signed-in');
    expect(screen.queryByTestId('pair-install')).toBeNull();
  });

  it('shows the failed state for a used or expired code', async () => {
    completeStatus = 409;
    window.history.replaceState(null, '', `/pair#${TOKEN}`);
    renderIn(<Pair />);
    await userEvent.click(screen.getByRole('button', { name: W.usePasskey }));
    await screen.findByText(W.codeFailed);
  });

  it('keeps the code usable when the passkey prompt is cancelled', async () => {
    webauthn.startRegistration.mockRejectedValueOnce(new Error('NotAllowedError'));
    window.history.replaceState(null, '', `/pair#${TOKEN}`);
    renderIn(<Pair />);
    await userEvent.click(screen.getByRole('button', { name: W.usePasskey }));
    await screen.findByText(W.passkeyCancelled);
    expect(screen.getByRole('button', { name: W.tryAgain })).toBeTruthy();
  });

  it('shows the failed state without a code', () => {
    renderIn(<Pair />);
    expect(screen.getByText(W.codeFailed)).toBeTruthy();
  });
});

describe('the computer side (/start/devices)', () => {
  it('shows the QR code and the drawn words, then the connected phone without a reload', async () => {
    states = ['waiting', 'connected'];
    renderIn(<StartDevices />);
    expect(screen.getByText(W.setupTitle)).toBeTruthy();
    expect(screen.getByText(W.scanTitle)).toBeTruthy();
    await screen.findByRole('img', { name: W.codeLabel });
    await screen.findByText(W.connected('Pieter’s phone'), {}, { timeout: 5000 });
    // the device list is asked again once the phone is connected
    await waitFor(() =>
      expect(calls.filter((c) => c.url === '/api/push/subscriptions').length).toBeGreaterThan(1),
    );
    expect(screen.getByText(W.watchTitle)).toBeTruthy();
    expect(screen.getByText(W.policyTitle)).toBeTruthy();
  });

  it('says how to answer on the watch itself', () => {
    states = ['waiting'];
    renderIn(<StartDevices />);
    expect(
      screen.getByText(
        'Shows each decision. A tap opens it on your iPhone. To answer on the watch itself, add Apple Watch answers under Settings, Phones and watches.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/come later/)).toBeNull();
  });

  it('shows the failed state for an expired code and makes a new one', async () => {
    states = ['expired'];
    renderIn(<StartDevices />);
    await screen.findByText(W.codeFailed);
    states = ['waiting'];
    await userEvent.click(screen.getByRole('button', { name: W.newCode }));
    await waitFor(() => expect(created).toBe(2));
  });
});
