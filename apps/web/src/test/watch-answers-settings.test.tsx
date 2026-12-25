import { defaultPushPreferences } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const webauthn = vi.hoisted(() => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

import { ToastProvider } from '../components/ui.tsx';
import { DEVICE_WORDS } from '../lib/device-words.ts';
import { Devices } from '../pages/settings/Devices.tsx';

const W = DEVICE_WORDS.watch;
const json = (b: unknown, status = 200) =>
  new Response(b === undefined ? null : JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const KEY = '0192f3a0-0000-7000-8000-0000000000c1';
const CHALLENGE = '0192f3a0-0000-7000-8000-0000000000c2';
const PHONE = '0192f3a0-0000-7000-8000-0000000000a1';
const SECRET = `gww_${'k'.repeat(43)}`;

const watchKey = (over: Record<string, unknown> = {}) => ({
  id: KEY,
  label: "Sam's Apple Watch",
  kind: 'watch_shortcut',
  createdAt: '2026-12-01T10:00:00.000Z',
  expiresAt: '2026-12-31T10:00:00.000Z',
  lastUsedAt: null,
  firstUsedAt: null,
  state: 'waiting',
  mayDecide: 'routine',
  ...over,
});

let calls: Array<{ method: string; url: string; body?: any }>;
let watchKeys: Array<Record<string, unknown>>;
let keyState: string;

beforeEach(() => {
  calls = [];
  watchKeys = [];
  keyState = 'waiting';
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
        return json({
          devices: [
            {
              id: PHONE,
              label: 'iPhone',
              endpoint: 'https://push.example.com/abc',
              createdAt: '2026-10-01T10:00:00.000Z',
              lastSuccessAt: null,
              lastFailureAt: null,
              failureCount: 0,
              kind: 'phone',
              mayDecide: 'routine',
              passkey: true,
            },
          ],
          signInPasskeys: [],
          watchKeys,
        });
      if (url === '/api/auth/me')
        return json({
          user: {
            id: PHONE,
            email: 'sam@example.com',
            displayName: 'Sam Jones',
            status: 'active',
            createdAt: '2026-10-01T10:00:00.000Z',
            lastLoginAt: null,
          },
          isAdmin: false,
        });
      if (url === '/api/devices/watch-keys/options')
        return json({ challengeId: CHALLENGE, options: { challenge: 'abc' } });
      if (url === '/api/devices/watch-keys' && method === 'POST') {
        watchKeys = [watchKey()];
        return json({ key: watchKey(), secret: SECRET }, 201);
      }
      if (url === `/api/devices/watch-keys/${KEY}` && method === 'GET')
        return json(watchKey({ state: keyState }));
      if (url === `/api/devices/watch-keys/${KEY}/renew`)
        return json(watchKey({ state: 'active', expiresAt: '2027-01-30T10:00:00.000Z' }));
      if (url === `/api/devices/watch-keys/${KEY}` && method === 'DELETE') {
        watchKeys = [];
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

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

describe('Settings > Phones and watches: Apple Watch answers', () => {
  it('adds a watch: name, passkey, the key shown once, then waiting until the first run', async () => {
    renderPage();
    await userEvent.click(await screen.findByTestId('watch-add'));
    const sheet = await screen.findByTestId('watch-sheet');
    const label = within(sheet).getByTestId('watch-label');
    await waitFor(() => expect(label).toHaveValue("Sam's Apple Watch"));
    await userEvent.click(within(sheet).getByTestId('watch-confirm'));
    expect(await within(sheet).findByTestId('watch-secret')).toHaveTextContent(SECRET);
    expect(webauthn.startAuthentication).toHaveBeenCalledTimes(1);
    expect(calls.find((c) => c.url === '/api/devices/watch-keys/options')?.body).toEqual({
      purpose: 'issue',
    });
    const issued = calls.find((c) => c.url === '/api/devices/watch-keys' && c.method === 'POST');
    expect(issued?.body).toMatchObject({ label: "Sam's Apple Watch", challengeId: CHALLENGE });
    expect(issued?.body.credential.id).toBe('cred1');
    // the secret never goes into a URL
    expect(calls.some((c) => c.url.includes(SECRET))).toBe(false);
    expect(within(sheet).getByTestId('watch-waiting')).toHaveTextContent(W.waiting);
    keyState = 'active';
    expect(await within(sheet).findByTestId('watch-connected', {}, { timeout: 4000 })).toHaveTextContent(
      W.connected("Sam's Apple Watch"),
    );
  });

  it('a refused passkey shows why and issues no key', async () => {
    webauthn.startAuthentication.mockRejectedValue(new Error('The passkey prompt was cancelled.'));
    renderPage();
    await userEvent.click(await screen.findByTestId('watch-add'));
    await userEvent.click(await screen.findByTestId('watch-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('cancelled');
    expect(calls.some((c) => c.url === '/api/devices/watch-keys' && c.method === 'POST')).toBe(false);
    expect(screen.queryByTestId('watch-secret')).toBeNull();
  });

  it('renews with a passkey step-up', async () => {
    watchKeys = [watchKey({ state: 'active', lastUsedAt: '2026-12-20T10:00:00.000Z' })];
    renderPage();
    const row = await screen.findByTestId('watch-row');
    expect(row).toHaveTextContent(W.row("Sam's Apple Watch"));
    await userEvent.click(within(row).getByTestId('watch-renew'));
    expect(await within(row).findByTestId('watch-renewed')).toBeTruthy();
    expect(webauthn.startAuthentication).toHaveBeenCalledTimes(1);
    expect(calls.find((c) => c.url === '/api/devices/watch-keys/options')?.body).toEqual({
      purpose: 'renew',
      keyId: KEY,
    });
    expect(calls.find((c) => c.url === `/api/devices/watch-keys/${KEY}/renew`)?.body).toMatchObject({
      challengeId: CHALLENGE,
    });
  });

  it('removes after a confirm, with no passkey; the row is gone', async () => {
    watchKeys = [watchKey({ state: 'active' })];
    renderPage();
    const row = await screen.findByTestId('watch-row');
    await userEvent.click(within(row).getByTestId('watch-remove'));
    await userEvent.click(await screen.findByRole('button', { name: W.remove }));
    await waitFor(() => expect(screen.queryByTestId('watch-row')).toBeNull());
    expect(calls.some((c) => c.method === 'DELETE' && c.url === `/api/devices/watch-keys/${KEY}`)).toBe(true);
    expect(webauthn.startAuthentication).not.toHaveBeenCalled();
    expect(await screen.findByTestId('watch-add')).toBeTruthy();
  });

  it('an ended key says so and offers Renew', async () => {
    watchKeys = [watchKey({ state: 'expired' })];
    renderPage();
    expect(await screen.findByTestId('watch-ended')).toHaveTextContent(W.ended);
  });
});
