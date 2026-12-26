import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnswerFromNotifications } from '../components/settings/AnswerFromNotifications.tsx';

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

let setting: { enabled: boolean; explicit: boolean | null; phoneAdded: boolean };
let puts: unknown[];
let failPut = false;

beforeEach(() => {
  puts = [];
  failPut = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === '/api/push/answer-setting' && (init.method ?? 'GET') === 'GET') return json(setting);
      if (url === '/api/push/answer-setting' && init.method === 'PUT') {
        if (failPut) return json({ error: { code: 'boom', message: 'boom' } }, 500);
        const b = JSON.parse(String(init.body)) as { enabled: boolean };
        puts.push(b);
        setting = { ...setting, enabled: b.enabled, explicit: b.enabled };
        return json(setting);
      }
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AnswerFromNotifications />
    </QueryClientProvider>,
  );
}

describe('Answer from notifications', () => {
  it('no phone yet: off, with the empty-state words', async () => {
    setting = { enabled: false, explicit: null, phoneAdded: false };
    show();
    const sw = await screen.findByTestId('answer-from-notifications-switch');
    expect(sw).not.toBeChecked();
    expect(screen.getByText('Answer from notifications')).toBeInTheDocument();
    expect(screen.getByText('Routine decisions')).toBeInTheDocument();
    expect(screen.getByTestId('answer-from-notifications-empty')).toHaveTextContent(
      'On once you add a phone.',
    );
  });

  it('a phone added: on by default, and turning it off is saved', async () => {
    setting = { enabled: true, explicit: null, phoneAdded: true };
    show();
    const sw = await screen.findByTestId('answer-from-notifications-switch');
    expect(sw).toBeChecked();
    expect(screen.queryByTestId('answer-from-notifications-empty')).toBeNull();
    await userEvent.click(sw);
    await waitFor(() => expect(puts).toEqual([{ enabled: false }]));
    await waitFor(() => expect(screen.getByTestId('answer-from-notifications-switch')).not.toBeChecked());
  });

  it('a failed save says so', async () => {
    setting = { enabled: true, explicit: null, phoneAdded: true };
    failPut = true;
    show();
    await userEvent.click(await screen.findByTestId('answer-from-notifications-switch'));
    expect(await screen.findByText('Could not save. Try again.')).toBeInTheDocument();
  });
});
