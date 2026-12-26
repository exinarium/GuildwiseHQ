import { defaultPushPreferences } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { DEVICE_WORDS as W } from '../lib/device-words.ts';
import { Devices, mayDecideLine } from '../pages/settings/Devices.tsx';

const json = (b: unknown, status = 200) =>
  new Response(b === undefined ? null : JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json' },
  });

interface Call {
  method: string;
  url: string;
  body?: any;
}
let calls: Call[];
let devices: Array<Record<string, unknown>>;
let devicesFail: boolean;
let signInPasskeys: Array<Record<string, unknown>>;
let setting: { enabled: boolean; explicit: boolean | null; phoneAdded: boolean; wristPolicy: string };
let testResult: { sent: number; failed: number };

const PHONE = '0192f3a0-0000-7000-8000-0000000000a1';
const LAPTOP = '0192f3a0-0000-7000-8000-0000000000a2';
const device = (over: Record<string, unknown> = {}) => ({
  id: PHONE,
  label: 'Android Chrome',
  endpoint: 'https://push.example.com/abc',
  createdAt: '2026-10-01T10:00:00.000Z',
  lastSuccessAt: null,
  lastFailureAt: null,
  failureCount: 0,
  kind: 'phone',
  mayDecide: 'routine',
  ...over,
});

beforeEach(() => {
  calls = [];
  devices = [];
  devicesFail = false;
  signInPasskeys = [];
  setting = { enabled: true, explicit: null, phoneAdded: true, wristPolicy: 'routine' };
  testResult = { sent: 1, failed: 0 };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url === '/api/push/config') return json({ enabled: true, publicKey: 'BAAA' });
      if (url === '/api/push/subscriptions' && method === 'GET')
        return devicesFail
          ? json({ error: { code: 'x', message: 'down' } }, 500)
          : json({ devices, signInPasskeys });
      if (url.startsWith('/api/push/sign-in-passkeys/') && method === 'DELETE') {
        signInPasskeys = signInPasskeys.filter((k) => !url.endsWith(String(k.id)));
        return new Response(null, { status: 204 });
      }
      if (url.startsWith('/api/push/subscriptions/') && method === 'DELETE') {
        devices = devices.filter((d) => !url.endsWith(String(d.id)));
        return new Response(null, { status: 204 });
      }
      if (url === '/api/push/answer-setting' && method === 'GET') return json(setting);
      if (url === '/api/push/answer-setting' && method === 'PUT') {
        const enabled = JSON.parse(String(init.body)).enabled as boolean;
        setting = { ...setting, enabled, explicit: enabled, wristPolicy: enabled ? 'routine' : 'nothing' };
        return json(setting);
      }
      if (url === '/api/push/preferences' && method === 'GET') return json(defaultPushPreferences());
      if (url === '/api/push/preferences' && method === 'PUT') {
        const b = JSON.parse(String(init.body));
        return json({ ...defaultPushPreferences(), quietHours: b.quietHours });
      }
      if (url === '/api/push/test') return json(testResult);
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

describe('Settings > Phones and watches', () => {
  it('lists a sign-in passkey that no device carries, and Remove revokes it', async () => {
    const KEY = '0192f3a0-0000-7000-8000-0000000000b1';
    signInPasskeys = [{ id: KEY, name: 'iPhone', createdAt: '2026-10-01T10:00:00.000Z', lastUsedAt: null }];
    renderPage();
    expect(await screen.findByTestId(`sign-in-passkey-${KEY}`)).toBeTruthy();
    expect(screen.getByText(W.signInOnlyLine)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: `${W.remove} iPhone` }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'DELETE' && c.url === `/api/push/sign-in-passkeys/${KEY}`)).toBe(
        true,
      ),
    );
    await waitFor(() => expect(screen.queryByTestId('sign-in-passkeys')).toBeNull());
  });

  it('shows the drawn title and sentence, and each device with what it may decide', async () => {
    devices = [
      device(),
      device({
        id: LAPTOP,
        label: 'Linux Chrome',
        kind: 'computer',
        mayDecide: 'everything',
        failureCount: 2,
      }),
    ];
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Phones and watches' })).toBeTruthy();
    expect(screen.getByText('Where decisions reach you, and what each device may decide.')).toBeTruthy();
    expect(await screen.findByText('No passkey · routine decisions only')).toBeTruthy();
    expect(screen.getByText('Passkey · may decide everything')).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
    expect(screen.getByText('2 failed attempts')).toBeTruthy();
  });

  it('words each decide line as drawn', () => {
    expect(mayDecideLine({ kind: 'computer', mayDecide: 'everything', passkey: false })).toBe(
      'Passkey · may decide everything',
    );
    expect(mayDecideLine({ kind: 'phone', mayDecide: 'routine', passkey: false })).toBe(
      'No passkey · routine decisions only',
    );
    expect(mayDecideLine({ kind: 'phone', mayDecide: 'nothing', passkey: false })).toBe(W.mayDecideNothing);
  });

  it('never says a phone added by scanning may decide everything: its passkey only signs in', () => {
    expect(mayDecideLine({ kind: 'phone', mayDecide: 'routine', passkey: true })).toBe(
      'Passkey for sign-in · routine decisions only',
    );
    expect(mayDecideLine({ kind: 'phone', mayDecide: 'nothing', passkey: true })).toBe(
      'Passkey for sign-in · Nothing: just tell me',
    );
    expect(Object.values(W.mayDecide).join(' ')).not.toContain('fingerprint');
  });

  it('shows a mirrored Wear OS watch under its phone', async () => {
    devices = [device({ watch: 'wear_os' })];
    renderPage();
    expect(await screen.findByTestId(`device-${PHONE}-watch`)).toBeTruthy();
    expect(screen.getByText('Wear OS watch')).toBeTruthy();
  });

  it('empty: computer, phone and watch, each Not added; no wrist policy without a phone', async () => {
    renderPage();
    const empty = await screen.findByTestId('devices-empty');
    expect(empty.textContent).toContain('Computer');
    expect(empty.textContent).toContain('Phone');
    expect(empty.textContent).toContain('Watch');
    expect(screen.getAllByText('Not added')).toHaveLength(3);
    expect(screen.queryByTestId('wrist-policy')).toBeNull();
  });

  it('waiting, then failed with a retry that loads the list', async () => {
    devicesFail = true;
    renderPage();
    expect(screen.getByRole('status')).toBeTruthy();
    expect(await screen.findByText('Your devices could not be loaded.')).toBeTruthy();
    devicesFail = false;
    devices = [device()];
    await userEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByTestId(`device-${PHONE}`)).toBeTruthy();
  });

  it('removes a device', async () => {
    devices = [device()];
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Android Chrome' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'DELETE' && c.url === `/api/push/subscriptions/${PHONE}`)).toBe(
        true,
      ),
    );
    expect(await screen.findByTestId('devices-empty')).toBeTruthy();
  });

  it('the wrist policy: routine by default with its chip, saved as nothing, and shown saved after a reload', async () => {
    devices = [device()];
    const first = renderPage();
    const card = await screen.findByTestId('wrist-policy');
    expect(card.textContent).toContain('What your wrist may decide');
    expect(card.textContent).toContain('On unless you change it');
    expect(card.textContent).toContain('Nothing: just tell me');
    expect((screen.getByTestId('wrist-routine') as HTMLInputElement).checked).toBe(true);
    await userEvent.click(screen.getByTestId('wrist-nothing'));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT' && c.url === '/api/push/answer-setting')?.body).toEqual({
        enabled: false,
      }),
    );
    first.unmount();
    renderPage();
    await waitFor(() => expect((screen.getByTestId('wrist-nothing') as HTMLInputElement).checked).toBe(true));
    expect(screen.getByTestId('wrist-policy').textContent).not.toContain('On unless you change it');
  });

  it('quiet hours: the drawn sentence with the person’s times, saved for every organization', async () => {
    devices = [device()];
    renderPage();
    const quiet = await screen.findByTestId('devices-quiet');
    expect(quiet.textContent).toContain(
      'Hold routine decisions between 22:00 and 07:00. Anything blocking a release still comes through.',
    );
    await userEvent.click(screen.getByTestId('devices-quiet-enabled'));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT' && c.url === '/api/push/preferences')?.body).toEqual({
        quietHours: { enabled: true, start: '22:00', end: '07:00' },
        allOrgs: true,
      }),
    );
  });

  it('Send a test: to all devices or one, and the sent and failed results', async () => {
    devices = [device()];
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Send a test' }));
    expect(await screen.findByText('Test sent to 1 device')).toBeTruthy();
    expect(calls.find((c) => c.url === '/api/push/test')?.body).toEqual({});
    testResult = { sent: 0, failed: 1 };
    await userEvent.selectOptions(screen.getByTestId('devices-test-target'), PHONE);
    await userEvent.click(screen.getByRole('button', { name: 'Send a test' }));
    expect(
      await screen.findByText('The test could not be delivered. Remove the device and add it again.'),
    ).toBeTruthy();
    expect(calls.filter((c) => c.url === '/api/push/test').at(-1)?.body).toEqual({ deviceId: PHONE });
  });
});
