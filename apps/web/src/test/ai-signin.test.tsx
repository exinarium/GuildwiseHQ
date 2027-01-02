import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationStatus, WorkstationIntegrationsResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHECK_ANSWER_TIMEOUT_MS } from '../lib/useAnswerWait.ts';
import { AiSignInScreen, Done, nextAfterSignIn } from '../pages/ai-signin/AiSignIn.tsx';
import { foundOffer, reduce, signInMethodOf } from '../pages/ai-signin/flow.ts';
import { DRAWN, UNDRAWN } from '../pages/ai-signin/words.ts';

vi.mock('../lib/runner-seal.ts', async (orig) => ({
  ...(await orig<typeof import('../lib/runner-seal.ts')>()),
  sealIntegration: async () => 'sealed-envelope',
}));

const WS = '0192f3a0-0000-7000-8000-0000000000c1';
const NOW = '2026-12-16T10:00:00.000Z';

/** The drawn board texts (GW2-02 fr-12, fr-13, fr-14), as written in the repository. */
const SCREENS = readFileSync(join(__dirname, '../../../../docs/design/v2/GW2-02-SCREENS.md'), 'utf8');
const board = (id: string) => {
  const at = SCREENS.indexOf(`### ${id}`);
  return SCREENS.slice(at, SCREENS.indexOf('\n### ', at + 5));
};

const st = (
  kind: IntegrationStatus['kind'],
  state: IntegrationStatus['state'],
  over: Partial<IntegrationStatus> = {},
) => ({ kind, instance: '', state, scope: 'machine', checkedAt: NOW, ...over }) as IntegrationStatus;

const data = (integrations: IntegrationStatus[], connected = true): WorkstationIntegrationsResponse => ({
  workstation: { id: WS, name: 'Sam’s PC' },
  key: null,
  serverTime: NOW,
  runner: { connected, version: '9.0.0', integrationsVersion: 1, policy: null },
  integrations,
  activeSessions: [],
  legacy: false,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fetchMock = vi.fn();
let requests: Record<string, unknown>;
beforeEach(() => {
  requests = {};
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (init?.method === 'POST' && u.endsWith('/sessions'))
      return json({ id: 'sess-1', state: 'pending' }, 202);
    if (init?.method === 'POST' && u.endsWith('/install')) {
      const b = JSON.parse(String(init.body)) as { requestId: string };
      return json({ id: b.requestId, state: 'pending' }, 202);
    }
    const m = /\/requests\/([^/]+)$/.exec(u);
    if (m?.[1])
      return json(requests[m[1]] ?? { id: m[1], state: 'pending', prompt: null, status: null, error: null });
    if (u.includes('/ai-capacity')) return json({ org: { state: 'unknown' }, accounts: [] });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('open', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

const req = (id: string, over: Record<string, unknown>) => ({
  id,
  op: 'session',
  kind: 'codex',
  instance: '',
  method: 'codex_login',
  prompt: null,
  status: null,
  error: null,
  createdAt: NOW,
  updatedAt: NOW,
  expiresAt: NOW,
  ...over,
});

function show(d: WorkstationIntegrationsResponse) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <AiSignInScreen workstationId={WS} data={d} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('the drawn words are the board words', () => {
  it('every fr-12, fr-13 and fr-14 text used is on the board', () => {
    const f12 = board('fr-12-ai');
    for (const t of [
      DRAWN.title,
      DRAWN.lead,
      DRAWN.useThis,
      DRAWN.foundNote('Claude Code'),
      DRAWN.rules,
      DRAWN.seePlans,
    ])
      expect(f12).toContain(t);
    expect(f12).toContain(DRAWN.found('Claude Code'));
    expect(f12).toContain(DRAWN.foundAccount('sam@pawsome.studio', 'max'));
    expect(f12.toLowerCase()).toContain(DRAWN.orElse.toLowerCase());
    for (const r of DRAWN.rows) for (const t of [r.name, r.plan, r.action]) expect(f12).toContain(t);
    const f13 = board('fr-13-ai-browser');
    for (const t of [DRAWN.finishIn('ChatGPT'), DRAWN.finishLead('ChatGPT'), DRAWN.waitingFor('ChatGPT')])
      expect(f13).toContain(t);
    const f14 = board('fr-14-ai-done');
    for (const t of [
      DRAWN.signedInTitle('Claude'),
      DRAWN.storedOn('Sam’s PC'),
      DRAWN.accountOn('sam@pawsome.studio', 'Sam’s PC'),
      DRAWN.signedIn,
      DRAWN.next,
      DRAWN.addAnother,
      DRAWN.saveAndClose,
    ])
      expect(f14).toContain(t);
  });
});

describe('flow', () => {
  it('session end states map to done and the failed states', () => {
    const b = { name: 'browser', provider: 'claude', sessionId: 's' } as const;
    expect(reduce(b, { type: 'request', state: 'connected', status: null })).toMatchObject({ name: 'done' });
    expect(reduce(b, { type: 'request', state: 'expired' })).toMatchObject({
      name: 'failed',
      why: 'expired',
    });
    expect(reduce(b, { type: 'request', state: 'cancelled' })).toMatchObject({
      name: 'failed',
      why: 'cancelled',
    });
    expect(reduce(b, { type: 'request', state: 'failed', error: 'x' })).toMatchObject({
      why: 'signin',
      reason: 'x',
    });
    const i = { name: 'installing', provider: 'chatgpt', requestId: 'r' } as const;
    expect(reduce(i, { type: 'request', state: 'failed', error: 'The disk is full.' })).toMatchObject({
      name: 'failed',
      why: 'install',
      reason: 'The disk is full.',
    });
    expect(reduce(i, { type: 'request', state: 'done' })).toBe(i);
  });

  it('the found offer shows only while the runner is not signed in; the route comes from the runner', () => {
    const found = { label: 'me@x.test', source: 'runner' as const, checkedAt: NOW };
    expect(foundOffer([st('claude-code', 'not_connected', { found })])?.provider).toBe('claude');
    expect(foundOffer([st('claude-code', 'connected', { found })])).toBeNull();
    expect(
      signInMethodOf(st('claude-code', 'not_connected', { signInMethod: 'claude_login' }), 'claude'),
    ).toBe('claude_login');
    expect(signInMethodOf(undefined, 'chatgpt')).toBe('codex_login');
  });
});

describe('Sign in to your AI', () => {
  it('empty: no sign-in found shows the list with the drawn words and no "Use this"', () => {
    show(data([st('claude-code', 'not_connected')]));
    expect(screen.getByText(DRAWN.title)).toBeInTheDocument();
    expect(screen.getByText(DRAWN.lead)).toBeInTheDocument();
    expect(screen.queryByText(DRAWN.useThis)).not.toBeInTheDocument();
    expect(screen.getByText('Plus or Pro plan, runs Codex')).toBeInTheDocument();
    expect(screen.getByText('Paste key')).toBeInTheDocument();
  });

  it('found: "Use this" starts the runner’s own sign-in with the method the runner names, then waits', async () => {
    show(
      data([
        st('claude-code', 'not_connected', {
          signInMethod: 'claude_login',
          found: { label: 'sam@pawsome.studio', plan: 'max', source: 'installer', checkedAt: NOW },
        }),
      ]),
    );
    expect(screen.getByText(DRAWN.found('Claude Code'))).toBeInTheDocument();
    expect(screen.getByText('sam@pawsome.studio · Max plan')).toBeInTheDocument();
    expect(screen.getByText(DRAWN.foundNote('Claude Code'))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: DRAWN.useThis }));
    await screen.findByText(DRAWN.finishIn('Claude'));
    expect(screen.getByText(DRAWN.waitingFor('Claude'))).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/sessions'));
    expect(JSON.parse(String((post?.[1] as RequestInit | undefined)?.body))).toEqual({
      kind: 'claude-code',
      instance: '',
      method: 'claude_login',
    });
  });

  it('Codex sign-in: shows the host and the code, then connected', async () => {
    requests['sess-1'] = req('sess-1', {
      state: 'awaiting_user',
      prompt: {
        url: 'https://auth.openai.com/codex/device',
        urlHost: 'auth.openai.com',
        userCode: 'AB12-CD345',
      },
    });
    show(data([st('codex', 'not_connected', { signInMethod: 'codex_login' })]));
    await userEvent.click(screen.getByRole('button', { name: 'Sign in: ChatGPT' }));
    expect(await screen.findByText('auth.openai.com')).toBeInTheDocument();
    expect(screen.getByText(UNDRAWN.deviceCode('ChatGPT', 'AB12-CD345'))).toBeInTheDocument();
    requests['sess-1'] = req('sess-1', {
      state: 'connected',
      status: st('codex', 'connected', { account: 'sam@pawsome.studio' }),
    });
    expect(
      await screen.findByText(DRAWN.signedInTitle('ChatGPT'), {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(DRAWN.accountOn('sam@pawsome.studio', 'Sam’s PC'))).toBeInTheDocument();
  });

  it('expired: the failed state and a retry', async () => {
    requests['sess-1'] = req('sess-1', { state: 'expired' });
    show(data([st('codex', 'not_connected')]));
    await userEvent.click(screen.getByRole('button', { name: 'Sign in: ChatGPT' }));
    expect(await screen.findByText(UNDRAWN.expired('ChatGPT'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: UNDRAWN.tryAgain })).toBeInTheDocument();
  });

  it('missing runtime: installs first; a failed install shows the reason and a retry', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === 'POST' && u.endsWith('/install')) {
        const b = JSON.parse(String(init.body)) as { requestId: string };
        requests[b.requestId] = req(b.requestId, {
          op: 'install',
          state: 'failed',
          error: 'The disk is full.',
        });
        return json({ id: b.requestId, state: 'pending' }, 202);
      }
      const m = /\/requests\/([^/]+)$/.exec(u);
      return json(m?.[1] ? requests[m[1]] : {});
    });
    show(data([st('codex', 'unavailable', { installable: true })]));
    await userEvent.click(screen.getByRole('button', { name: 'Sign in: ChatGPT' }));
    expect(await screen.findByText(UNDRAWN.installFailed('Codex', 'Sam’s PC'))).toBeInTheDocument();
    expect(screen.getByText('The disk is full.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: UNDRAWN.tryAgain })).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/install'));
    expect(JSON.parse(String((post?.[1] as RequestInit | undefined)?.body))).toMatchObject({ kind: 'codex' });
  });

  it('install success goes on to the sign-in', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === 'POST' && u.endsWith('/install')) {
        const b = JSON.parse(String(init.body)) as { requestId: string };
        requests[b.requestId] = req(b.requestId, { op: 'install', state: 'done' });
        return json({ id: b.requestId, state: 'pending' }, 202);
      }
      if (init?.method === 'POST' && u.endsWith('/sessions'))
        return json({ id: 'sess-1', state: 'pending' }, 202);
      const m = /\/requests\/([^/]+)$/.exec(u);
      return json(m?.[1] ? (requests[m[1]] ?? req(m[1], { state: 'pending' })) : {});
    });
    show(data([st('claude-code', 'unavailable', { installable: true })]));
    await userEvent.click(screen.getByRole('button', { name: 'Sign in: Claude' }));
    expect(await screen.findByText(DRAWN.finishIn('Claude'), {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it('the API key dialog says where the key is kept', async () => {
    show(data([]));
    await userEvent.click(screen.getByRole('button', { name: 'Paste key: An API key' }));
    expect(screen.getAllByText(UNDRAWN.keyTitle).length).toBeGreaterThan(0);
    expect(screen.getByText(UNDRAWN.keyNote('Sam’s PC'))).toBeInTheDocument();
    expect(screen.getByText(UNDRAWN.keyFor.chatgpt)).toBeInTheDocument();
  });

  it('offline computer', () => {
    show(data([], false));
    expect(screen.getByText(UNDRAWN.offline('Sam’s PC'))).toBeInTheDocument();
  });

  it('done with a key: "Key ending" and never the key', () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <Done
            provider="claude"
            status={st('claude-code', 'connected', { method: 'api_key', keyEnding: '9f2c' })}
            computer="Sam’s PC"
            onAnother={() => undefined}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText(DRAWN.signedInTitle('Claude'))).toBeInTheDocument();
    expect(screen.getByText('Key ending 9f2c · on Sam’s PC')).toBeInTheDocument();
    expect(screen.getByText(DRAWN.signedIn)).toBeInTheDocument();
  });

  it('after a sign-in, "Next: connect your code" opens Settings > Code hosting (the setup code step), never AI accounts', () => {
    expect(nextAfterSignIn('w1')).toBe('/settings/code?computer=w1');
    expect(nextAfterSignIn()).toBe('/settings/code');
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <Done
            provider="claude"
            status={st('claude-code', 'connected', { method: 'api_key', keyEnding: '9f2c' })}
            computer="Sam’s PC"
            workstationId="w1"
            onAnother={() => undefined}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const next = screen.getByRole('link', { name: DRAWN.next });
    expect(next).toHaveAttribute('href', '/settings/code?computer=w1');
    expect(next.getAttribute('href')).not.toMatch(/^\/settings\/ai/);
  });
});

describe('making a main account: waiting for the computer', () => {
  const passTimeOut = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(CHECK_ANSWER_TIMEOUT_MS);
    });
  const urls = () =>
    fetchMock.mock.calls.map(([u, i]) => `${(i as RequestInit | undefined)?.method ?? 'GET'} ${String(u)}`);
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it('a sign-in the computer does not start times out; Try again cancels it, then begins a new one', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    show(data([st('codex', 'not_connected', { signInMethod: 'codex_login' })]));
    await user.click(screen.getByRole('button', { name: 'Sign in: ChatGPT' }));
    const wait = await screen.findByTestId('ai-browser-status');
    expect(wait).toHaveAttribute('role', 'status');
    expect(wait).toHaveTextContent(DRAWN.waitingFor('ChatGPT'));
    expect(screen.getByTestId('checking-indicator')).toBeInTheDocument();

    await passTimeOut();
    expect(wait).toHaveTextContent('Sam’s PC has not answered yet.');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(urls().filter((u) => u.endsWith('/sessions'))).toHaveLength(2));
    const cancelAt = urls().findIndex(
      (u) => u === `POST /api/workstations/${WS}/integrations/sessions/sess-1/cancel`,
    );
    expect(cancelAt).toBeGreaterThan(-1);
    expect(cancelAt).toBeLessThan(urls().findLastIndex((u) => u.endsWith('/sessions')));
  });

  it('while the person signs in on the provider page the wait has no time-out', async () => {
    requests['sess-1'] = req('sess-1', {
      state: 'awaiting_user',
      prompt: {
        url: 'https://auth.openai.com/codex/device',
        urlHost: 'auth.openai.com',
        userCode: 'AB12-CD345',
      },
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    show(data([st('codex', 'not_connected', { signInMethod: 'codex_login' })]));
    await user.click(screen.getByRole('button', { name: 'Sign in: ChatGPT' }));
    expect(await screen.findByText('auth.openai.com')).toBeInTheDocument();
    await passTimeOut();
    expect(screen.getByText(DRAWN.waitingFor('ChatGPT'))).toBeInTheDocument();
    expect(screen.queryByText(/has not answered/)).toBeNull();
  });

  const withKey = (d: WorkstationIntegrationsResponse) =>
    ({ ...d, key: { kid: 'k1' } }) as unknown as WorkstationIntegrationsResponse;
  const codeSession = (updatedAt: string) =>
    req('sess-1', {
      kind: 'claude-code',
      method: 'claude_login',
      state: 'awaiting_code',
      updatedAt,
      prompt: { url: 'https://claude.ai/oauth', urlHost: 'claude.ai' },
    });
  const sendCode = async (user: ReturnType<typeof userEvent.setup>) => {
    const field = await screen.findByLabelText(UNDRAWN.pasteCode('Claude'));
    await user.type(field, 'abc-123');
    await user.click(screen.getByRole('button', { name: UNDRAWN.continue }));
    await waitFor(() => expect(urls().some((u) => u.endsWith('/sessions/sess-1/input'))).toBe(true));
  };

  it('a pasted code the computer does not take times out with Try again', async () => {
    requests['sess-1'] = codeSession(NOW);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    show(withKey(data([st('claude-code', 'not_connected', { signInMethod: 'claude_login' })])));
    await user.click(screen.getByRole('button', { name: 'Sign in: Claude' }));
    // waiting for the person to paste: no time-out
    await screen.findByLabelText(UNDRAWN.pasteCode('Claude'));
    await passTimeOut();
    expect(screen.queryByText(/has not answered/)).toBeNull();
    await sendCode(user);
    const wait = screen.getByTestId('ai-browser-status');
    expect(wait).toHaveTextContent(DRAWN.waitingFor('Claude'));
    await passTimeOut();
    expect(wait).toHaveTextContent('Sam’s PC has not answered yet.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a rejected code (the session changed, back at the code field) has no time-out', async () => {
    requests['sess-1'] = codeSession(NOW);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    show(withKey(data([st('claude-code', 'not_connected', { signInMethod: 'claude_login' })])));
    await user.click(screen.getByRole('button', { name: 'Sign in: Claude' }));
    await sendCode(user);
    // the computer answered: the code was wrong, the person types it again
    requests['sess-1'] = codeSession('2026-12-16T10:00:05.000Z');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await passTimeOut();
    expect(screen.queryByText(/has not answered/)).toBeNull();
    expect(screen.getByText(DRAWN.waitingFor('Claude'))).toBeInTheDocument();
  });

  it('an API key the computer does not take: no success before the answer, then a time-out and Try again back to the key form', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    show(withKey(data([])));
    await user.click(screen.getByRole('button', { name: 'Paste key: An API key' }));
    await user.type(screen.getByLabelText(UNDRAWN.keyTitle), 'sk-test-1234');
    await user.click(screen.getByRole('button', { name: UNDRAWN.saveKey }));
    const wait = await screen.findByTestId('ai-key-status');
    await waitFor(() => expect(wait).toHaveAttribute('data-phase', 'waiting'));
    expect(wait).toHaveAttribute('role', 'status');
    expect(wait).toHaveTextContent(DRAWN.waitingFor('Claude'));
    expect(screen.getByRole('button', { name: UNDRAWN.saveKey })).toBeDisabled();
    expect(screen.queryByText(DRAWN.signedInTitle('Claude'))).toBeNull();

    await passTimeOut();
    expect(wait).toHaveTextContent('Sam’s PC has not answered yet.');
    expect(screen.queryByText(DRAWN.signedInTitle('Claude'))).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByTestId('ai-key-status')).toHaveAttribute('data-phase', 'idle');
    expect(screen.getByLabelText(UNDRAWN.keyTitle)).toHaveValue('');
    expect(screen.queryByText(/has not answered/)).toBeNull();
  });

  it('an API key the computer takes shows the success only after the answer', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    show(withKey(data([])));
    await user.click(screen.getByRole('button', { name: 'Paste key: An API key' }));
    await user.type(screen.getByLabelText(UNDRAWN.keyTitle), 'sk-test-1234');
    await user.click(screen.getByRole('button', { name: UNDRAWN.saveKey }));
    await screen.findByTestId('checking-indicator');
    expect(screen.queryByText(DRAWN.signedInTitle('Claude'))).toBeNull();
    const post = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/connect'));
    const id = (JSON.parse(String((post?.[1] as RequestInit | undefined)?.body)) as { requestId: string })
      .requestId;
    requests[id] = req(id, {
      op: 'connect',
      kind: 'claude-code',
      method: 'api_key',
      state: 'done',
      status: st('claude-code', 'connected', { method: 'api_key', keyEnding: '1234' }),
    });
    expect(await screen.findByText(DRAWN.signedInTitle('Claude'), {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('a runtime install keeps the indicator past the time-out (the request expiry ends it)', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    show(data([st('codex', 'unavailable', { installable: true })]));
    await user.click(screen.getByRole('button', { name: 'Sign in: ChatGPT' }));
    const wait = await screen.findByTestId('ai-install-status');
    await passTimeOut();
    expect(wait).toHaveAttribute('data-phase', 'waiting');
    expect(screen.getByTestId('checking-indicator')).toBeInTheDocument();
    expect(screen.queryByText(/has not answered/)).toBeNull();
  });
});
