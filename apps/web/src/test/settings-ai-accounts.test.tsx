import {
  type AiRuntimeTile,
  buildAiRuntimeTiles,
  type HealthComputer,
  type IntegrationStatus,
  PROVIDER_ACCOUNTS_CAPABILITY,
} from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { SettingsAi } from '../pages/settings/SettingsSections.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WS = ID(10);
const WS2 = ID(11);
const OTHER = ID(20);
const NOW = new Date().toISOString();
const SECRET = 'sk-ant-api03-NEVERSHOWNANYWHERE-wxyz';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

interface Srv {
  own: unknown[] | 'fail';
  page: Record<string, Record<string, unknown> | 'fail'>;
  tiles: Record<string, AiRuntimeTile[] | 'fail'>;
  online: boolean;
  health: HealthComputer[] | 'fail';
  ws: unknown[];
  calls: Array<{ method: string; url: string; body?: Record<string, unknown> }>;
  /** Agents on the computer that use a main login (`mainAccountAgents`). */
  agents?: Array<{ scope: string; agentId: string; name: string }>;
  /** What a request poll answers (default: done). */
  request?: Record<string, unknown>;
}
let srv: Srv;
let publicKeyB64: string;
/** Holds back the AI runtimes of a computer until released. */
let holdTiles: Promise<void> | null = null;

const summary = (id = WS, over: Record<string, unknown> = {}) => ({
  id,
  name: id === WS ? 'Desk' : 'Laptop',
  connected: true,
  lastSeenAt: NOW,
  needsAttention: 0,
  total: 5,
  ...over,
});
const makePage = (
  id: string,
  integrations: IntegrationStatus[] = [],
  runner: Record<string, unknown> = {},
) => ({
  workstation: { id, name: id === WS ? 'Desk' : 'Laptop' },
  key: { keyId: 'key-3f9a', publicKey: publicKeyB64 },
  serverTime: NOW,
  runner: {
    connected: true,
    version: '1.12.0',
    integrationsVersion: 1,
    policy: { allowWeb: true, primaryPairing: true, machineScopeFromWeb: 'primary' },
    ...runner,
  },
  integrations,
  activeSessions: [],
  legacy: false,
});
const st = (over: Partial<IntegrationStatus> = {}): IntegrationStatus => ({
  kind: 'claude-code',
  instance: '',
  state: 'connected',
  checkedAt: NOW,
  scope: 'machine',
  ...over,
});
const info = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  main: key === 'main',
  source: 'config_dir' as const,
  login: 'ok' as const,
  usage: 'ok' as const,
  ...over,
});
const CAPS = ['claude-accounts:1', PROVIDER_ACCOUNTS_CAPABILITY];
const noneTiles = () =>
  buildAiRuntimeTiles({
    capabilities: CAPS,
    runtimes: [
      { id: 'claude-code', version: '2.1.0', available: true, accounts: [info('main', { login: 'none' })] },
      { id: 'codex', version: '0.163.0', available: true, accounts: [info('main', { login: 'none' })] },
      { id: 'gemini', version: '0.1.0', available: true, accounts: [info('main', { login: 'none' })] },
      { id: 'direct-model', version: 'v', available: true, keys: [] },
    ] as never,
  });
const fullTiles = () =>
  buildAiRuntimeTiles({
    capabilities: CAPS,
    runtimes: [
      { id: 'claude-code', version: '2.1.0', available: true, accounts: [info('main')] },
      {
        id: 'codex',
        version: '0.163.0',
        available: true,
        accounts: [info('main', { email: 'me@x.test' }), info('work', { canPromote: true })],
      },
      { id: 'gemini', version: '0.1.0', available: true, accounts: [info('main', { login: 'none' })] },
      {
        id: 'direct-model',
        version: 'v',
        available: true,
        keys: [
          { provider: 'anthropic', source: 'org', orgKey: true, orgIds: [ID(77)], accounts: [] },
          { provider: 'openai', source: 'workstation', orgKey: false, orgIds: [], accounts: [] },
        ],
      },
    ] as never,
  });
const health = (over: Partial<HealthComputer> = {}): HealthComputer => ({
  id: OTHER,
  name: 'Ben’s laptop',
  platform: 'linux',
  mine: false,
  canManage: false,
  ownerName: 'Ben',
  cloudKind: null,
  connected: true,
  lastSeenAt: NOW,
  runnerVersion: '1.12.0',
  preflight: {
    checkedAt: NOW,
    checks: [
      {
        id: 'ai-runtime-sign-in',
        title: 'AI account',
        detail: 'Claude signed in as ben@x.test.',
        state: 'ok',
      },
    ],
  },
  preflightSupport: 'yes',
  check: { state: 'idle', requestedAt: null },
  agentsWorking: 0,
  agentCount: 0,
  waiting: null,
  ...over,
});

beforeEach(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  publicKeyB64 = b64(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)));
  holdTiles = null;
  srv = {
    own: [summary()],
    page: { [WS]: makePage(WS) },
    tiles: { [WS]: noneTiles() },
    online: true,
    health: [],
    ws: [],
    calls: [],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      srv.calls.push({
        method,
        url,
        ...(init.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
      });
      if (url === '/api/auth/me')
        return json({
          user: {
            id: ID(1),
            email: 'me@example.test',
            displayName: 'Me',
            role: 'member',
            status: 'active',
            createdAt: NOW,
            lastLoginAt: null,
          },
          isAdmin: false,
          visibleProjectIds: [],
          features: { mockUi: false },
        });
      if (url === '/api/integrations/workstations')
        return srv.own === 'fail' ? json({ error: 'boom' }, 500) : json({ workstations: srv.own });
      if (url === '/api/workstations') return json({ workstations: srv.ws ?? [] });
      if (url === '/api/org/health')
        return srv.health === 'fail'
          ? json({ error: 'boom' }, 500)
          : json({ computers: srv.health, devices: { phones: 0, watches: 0 } });
      const m = /^\/api\/workstations\/([^/]+)\/(integrations|ai-runtimes|sudo-key)$/.exec(url);
      if (m && method === 'GET') {
        const id = m[1] as string;
        if (m[2] === 'sudo-key') return json({ keyId: 'key-3f9a', publicKey: publicKeyB64 });
        if (m[2] === 'integrations') {
          const p = srv.page[id];
          return !p || p === 'fail' ? json({ error: 'boom' }, 500) : json(p);
        }
        if (holdTiles) await holdTiles;
        const t = srv.tiles[id];
        return !t || t === 'fail'
          ? json({ error: 'boom' }, 500)
          : json({
              workstationId: id,
              online: srv.online,
              runnerVersion: '1.12.0',
              tiles: t,
              lastPromote: null,
              shareAccounts: false,
              pinnedProjects: [],
              mainAccountAgents: srv.agents ?? [],
            });
      }
      if (url.includes('/integrations/requests/'))
        return json({ id: ID(900), state: 'done', ...(srv.request ?? {}) });
      if (method !== 'GET') return json({ id: ID(900), state: 'pending', queued: true }, 202);
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function renderIt(path = '/settings/ai') {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <SettingsAi />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const row = (service: string, ws = WS) => screen.findByTestId(`ai-${ws}-${service}`);
const toggle = (service: string, ws = WS) => screen.findByTestId(`ai-${ws}-${service}-toggle`);
const callTo = (method: string, part: string) =>
  srv.calls.find((c) => c.method === method && c.url.includes(part));

/** A computer as /api/workstations lists it, with Claude Code and the direct API runtime. */
const station = (claudeLogin: 'ok' | 'none') => ({
  id: WS,
  userId: ID(1),
  name: 'Desk',
  platform: 'linux',
  hostname: 'desk.lan',
  runnerVersion: '1.12.0',
  status: 'active',
  connected: true,
  lastSeenAt: NOW,
  runtimes: [
    {
      id: 'claude-code',
      version: '2.1.0',
      available: true,
      accounts: [info('main', { login: claudeLogin })],
    },
    { id: 'direct-model', version: 'v', available: true, keys: [] },
  ],
  repos: [],
  pairedAt: NOW,
});

describe('Settings > AI accounts: deep links from the old setup places', () => {
  it('?computer&service=codex:work&connect=1 opens the ChatGPT row with the work account', async () => {
    srv.tiles[WS] = fullTiles();
    renderIt(`/settings/ai?computer=${WS}&service=codex%3Awork&connect=1`);
    expect(await toggle('chatgpt')).toHaveTextContent('Hide');
    expect(await screen.findByTestId('ai-account-codex-work')).toHaveAttribute('data-focus', 'true');
    expect(await toggle('gemini')).not.toHaveTextContent('Hide');
  });

  it('a link to a connected Claude waits for its state and opens Manage, never the Connect dialog', async () => {
    let release = () => {};
    holdTiles = new Promise<void>((r) => {
      release = r;
    });
    srv.tiles[WS] = fullTiles();
    renderIt(`/settings/ai?computer=${WS}&service=claude-code`);
    const r = await row('claude');
    // the sign-ins are in, the runtimes not yet: the state is unknown and the row waits
    expect(r).toHaveAttribute('data-state', 'unknown');
    expect(within(r).getByTestId(`ai-${WS}-claude-toggle`)).not.toHaveTextContent('Hide');
    expect(screen.queryByTestId('connect-dialog-claude-code')).toBeNull();
    release();
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    await waitFor(() => expect(within(r).getByTestId(`ai-${WS}-claude-toggle`)).toHaveTextContent('Hide'));
    expect(screen.queryByTestId('connect-dialog-claude-code')).toBeNull();
  });

  it('a click while the state is still loading wins over the link', async () => {
    let release = () => {};
    holdTiles = new Promise<void>((r) => {
      release = r;
    });
    srv.tiles[WS] = fullTiles();
    renderIt(`/settings/ai?computer=${WS}&service=gemini`);
    await userEvent.click(await toggle('gemini'));
    expect(await toggle('gemini')).toHaveTextContent('Hide');
    await userEvent.click(await toggle('gemini'));
    release();
    const r = await row('gemini');
    await waitFor(() => expect(r).not.toHaveAttribute('data-state', 'unknown'));
    expect(await toggle('gemini')).not.toHaveTextContent('Hide');
  });

  it('service=anthropic opens Model keys; the opencode tile is there too', async () => {
    srv.tiles[WS] = fullTiles();
    renderIt(`/settings/ai?computer=${WS}&service=anthropic`);
    expect(await toggle('keys')).toHaveTextContent('Hide');
    const keys = await row('keys');
    expect(await within(keys).findByTestId('ai-tile-anthropic')).toBeInTheDocument();
    expect(within(keys).getByTestId('ai-tile-opencode')).toBeInTheDocument();
  });

  it('a connected Claude row stays closed while the link names another row', async () => {
    srv.page[WS] = makePage(WS, [st({ account: 'me@x.test' })]);
    renderIt(`/settings/ai?computer=${WS}&service=gemini`);
    expect(await toggle('gemini')).toHaveTextContent('Hide');
    expect(await toggle('claude')).not.toHaveTextContent('Hide');
  });

  it('an id that is not an own computer opens nothing and makes no request for it', async () => {
    renderIt(`/settings/ai?computer=${OTHER}&service=gemini&connect=1`);
    expect(await toggle('gemini')).not.toHaveTextContent('Hide');
    expect(srv.calls.some((c) => c.url.includes(OTHER))).toBe(false);
  });

  it('Model keys offers "Use another provider" when no Claude account works here, and not when one does', async () => {
    srv.ws = [station('none')];
    renderIt(`/settings/ai?computer=${WS}&service=keys`);
    expect(await screen.findByTestId('no-claude-callout')).toBeInTheDocument();
  });

  it('no "Use another provider" when Claude works on the computer', async () => {
    srv.ws = [station('ok')];
    renderIt(`/settings/ai?computer=${WS}&service=keys`);
    const keys = await row('keys');
    await within(keys).findByTestId('ai-tile-opencode');
    expect(screen.queryByTestId('no-claude-callout')).toBeNull();
  });
});

describe('Settings > AI accounts: states', () => {
  it('shows a connected Claude account on its computer, with the account and the last check', async () => {
    srv.page[WS] = makePage(WS, [st({ account: 'me@x.test' })]);
    renderIt();
    const r = await row('claude');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    expect(within(r).getAllByText('Connected').length).toBeGreaterThan(0);
    expect(r).toHaveTextContent('me@x.test');
    expect(r).toHaveTextContent(/Checked .* ago/);
  });

  it('lists Claude, ChatGPT, Gemini and model keys on every own computer, in order', async () => {
    srv.own = [summary(), summary(WS2)];
    srv.page[WS2] = makePage(WS2);
    srv.tiles[WS2] = noneTiles();
    renderIt();
    for (const ws of [WS, WS2]) {
      const card = await screen.findByTestId(`ai-computer-${ws}`);
      await waitFor(() => expect(card.querySelector('ul')).not.toBeNull());
      const ids = [...(card.querySelector('ul')?.querySelectorAll(':scope > li') ?? [])].map((li) =>
        li.getAttribute('data-testid'),
      );
      expect(ids).toEqual(['claude', 'chatgpt', 'gemini', 'keys'].map((s) => `ai-${ws}-${s}`));
      expect(within(card).getByText('Guildwise app 1.12.0')).toBeInTheDocument();
      expect(within(card).queryByText(/runner 1\.12\.0/)).toBeNull();
    }
  });

  it('a service not set up says Not connected and offers Connect', async () => {
    renderIt();
    for (const s of ['claude', 'chatgpt', 'gemini', 'keys']) {
      const r = await row(s);
      await waitFor(() => expect(r).toHaveAttribute('data-state', 'not_connected'));
      expect(r).toHaveTextContent('Not connected');
      expect(await toggle(s)).toHaveTextContent('Connect');
    }
  });

  it('masks keys: only the last four of a Claude key, provider names for model keys, password inputs', async () => {
    srv.page[WS] = makePage(WS, [st({ method: 'api_key', keyEnding: 'wxyz' })]);
    srv.tiles[WS] = fullTiles();
    const user = userEvent.setup();
    renderIt();
    expect(await row('claude')).toHaveTextContent('Key ending wxyz');
    const keys = await row('keys');
    await waitFor(() => expect(keys).toHaveAttribute('data-state', 'connected'));
    expect(keys).toHaveTextContent('(organization key)');
    expect(document.body.textContent).not.toContain(SECRET);
    await user.click(await toggle('keys'));
    await user.click(await screen.findByTestId('ai-setkey-openai-main'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('ai-key-key-openai')).toHaveAttribute('type', 'password');
  });

  it('marks an offline computer, keeps the last known state and disables the actions', async () => {
    srv.own = [summary(WS, { connected: false, lastSeenAt: '2026-12-01T10:00:00.000Z' })];
    srv.page[WS] = makePage(WS, [st({ account: 'me@x.test' })], { connected: false });
    srv.online = false;
    const user = userEvent.setup();
    renderIt();
    const card = await screen.findByTestId(`ai-computer-${WS}`);
    expect(await within(card).findByText('Offline')).toBeInTheDocument();
    expect(card).toHaveTextContent('Last seen');
    expect(await screen.findByTestId('ai-offline')).toHaveTextContent('Desk is offline');
    const r = await row('claude');
    expect(r).toHaveAttribute('data-state', 'connected');
    expect(within(r).getByRole('button', { name: 'Replace' })).toBeDisabled();
    await user.click(await toggle('chatgpt'));
    expect(await screen.findByTestId('ai-signin-codex-main')).toBeDisabled();
    expect(screen.getByTestId('ai-signin-codex-main')).toHaveAttribute('title', 'Desk is offline.');
  });

  it('web changes turned off: shows the command that computer reported, per computer', async () => {
    const authority = (cli: string, shortCli: string | null) => ({
      localPolicy: true,
      setupPending: false,
      startupRefused: null,
      held: [],
      cli,
      shortCli,
    });
    const off = { policy: { allowWeb: false, primaryPairing: true, machineScopeFromWeb: 'primary' } };
    srv.own = [summary(WS), summary(WS2)];
    srv.page[WS] = makePage(WS, [], off);
    srv.page[WS2] = makePage(WS2, [], off);
    srv.tiles[WS2] = noneTiles();
    srv.ws = [
      {
        id: WS,
        userId: ID(1),
        name: 'Desk',
        connected: true,
        localAuthority: authority(
          'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner',
          null,
        ),
      },
      {
        id: WS2,
        userId: ID(1),
        name: 'Laptop',
        connected: true,
        localAuthority: authority(
          'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner',
          'guildwise-runner-uat',
        ),
      },
    ];
    renderIt();
    const desk = await screen.findByTestId(`ai-computer-${WS}`);
    const laptop = await screen.findByTestId(`ai-computer-${WS2}`);
    await waitFor(() =>
      expect(within(desk).getByTestId('ai-web-off')).toHaveTextContent(
        'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner integrations allow-web on',
      ),
    );
    await waitFor(() =>
      expect(within(laptop).getByTestId('ai-web-off')).toHaveTextContent(
        'guildwise-runner-uat integrations allow-web on',
      ),
    );
    expect(within(laptop).getByTestId('ai-web-off')).not.toHaveTextContent('sudo');
  });

  it('web changes turned off: an unknown command never shows the bare short form', async () => {
    srv.page[WS] = makePage(WS, [], {
      policy: { allowWeb: false, primaryPairing: true, machineScopeFromWeb: 'primary' },
    });
    renderIt();
    const note = await screen.findByTestId('ai-web-off');
    expect(within(note).getByTestId('runner-command')).toHaveAttribute('data-known', 'false');
    expect(note).not.toHaveTextContent(/(^|\s|\()guildwise-runner integrations/);
  });

  it('shows an error inside the card when a computer cannot be loaded, not an empty frame', async () => {
    srv.page[WS] = 'fail';
    renderIt();
    const card = await screen.findByTestId(`ai-computer-${WS}`);
    expect(await within(card).findByRole('button', { name: /try again/i })).toBeInTheDocument();
    expect(card.querySelectorAll('li[data-state]').length).toBe(0);
    expect(screen.queryByText('Each computer signs in to its AI on the computer itself.')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open Computers' })).toBeNull();
  });

  it('shows the error with a retry when the AI runtimes cannot be read, rows still from the sign-ins', async () => {
    srv.page[WS] = makePage(WS, [st({ kind: 'codex', account: 'me@x.test' })]);
    srv.tiles[WS] = 'fail';
    const user = userEvent.setup();
    renderIt();
    const r = await row('chatgpt');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    await user.click(await toggle('chatgpt'));
    expect(await within(r).findByTestId('ai-runtimes-error')).toBeInTheDocument();
  });

  it('shows a page error when neither list loads', async () => {
    srv.own = 'fail';
    srv.health = 'fail';
    renderIt();
    expect(await screen.findByTestId('ai-error')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add an AI account' })).toHaveAttribute('href', '/start/ai');
  });

  it('says there is no computer yet, with a way to add one', async () => {
    srv.own = [];
    renderIt();
    const empty = await screen.findByTestId('ai-empty');
    expect(empty).toHaveTextContent('No computer yet');
    expect(within(empty).getByRole('link', { name: 'Add a computer' })).toHaveAttribute(
      'href',
      '/settings/computers?add=1',
    );
  });
});

describe('Settings > AI accounts: connect, change and disconnect', () => {
  it('Claude: Connect opens the connect dialog of the main sign-in', async () => {
    const user = userEvent.setup();
    renderIt();
    await user.click(await toggle('claude'));
    expect(await screen.findByTestId('connect-dialog-claude-code')).toBeInTheDocument();
  });

  it('Claude: Remove posts the existing remove request and the row shows Not connected after', async () => {
    srv.page[WS] = makePage(WS, [st({ account: 'me@x.test' })]);
    const user = userEvent.setup();
    renderIt();
    const r = await row('claude');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    await user.click(await within(r).findByRole('button', { name: 'Remove' }));
    srv.page[WS] = makePage(WS, [st({ state: 'not_connected' })]);
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(callTo('POST', '/integrations/remove')).toBeDefined());
    expect(callTo('POST', '/integrations/remove')?.body).toMatchObject({ kind: 'claude-code', instance: '' });
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'not_connected'));
  });

  it('Claude: a missing program can be installed from the row', async () => {
    srv.page[WS] = makePage(WS, [st({ state: 'unavailable', installable: true })]);
    const user = userEvent.setup();
    renderIt();
    await user.click(await toggle('claude'));
    await user.click(await screen.findByTestId(`ai-install-${WS}-claude-code`));
    await waitFor(() => expect(callTo('POST', '/integrations/install')).toBeDefined());
    expect(callTo('POST', '/integrations/install')?.body).toMatchObject({ kind: 'claude-code' });
  });

  it('ChatGPT: Connect opens the Codex sign-in of the main account', async () => {
    const user = userEvent.setup();
    renderIt();
    await user.click(await toggle('chatgpt'));
    expect(await screen.findByTestId('connect-dialog-codex')).toBeInTheDocument();
  });

  it('ChatGPT: named Remove and Make main use the existing requests; the main one is signed out in a terminal', async () => {
    srv.page[WS] = makePage(WS, [st({ kind: 'codex', account: 'me@x.test' })]);
    srv.tiles[WS] = fullTiles();
    const user = userEvent.setup();
    renderIt();
    const r = await row('chatgpt');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    await user.click(await toggle('chatgpt'));
    expect(await screen.findByTestId(`ai-${WS}-chatgpt-terminal`)).toHaveTextContent(
      'sign out of Codex in a terminal on Desk',
    );
    expect(screen.queryByTestId('ai-remove-codex-main')).toBeNull();

    await user.click(screen.getByTestId('ai-remove-codex-work'));
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(callTo('POST', '/integrations/remove')).toBeDefined());
    expect(callTo('POST', '/integrations/remove')?.body).toMatchObject({ kind: 'codex', instance: 'work' });

    await user.click(screen.getByTestId('ai-promote-codex-work'));
    await user.click(await screen.findByRole('button', { name: 'Make main' }));
    await waitFor(() => expect(callTo('POST', '/accounts/promote')).toBeDefined());
    expect(callTo('POST', '/accounts/promote')?.body).toEqual({ scope: 'codex', key: 'work' });
  });

  describe('the main ChatGPT or Gemini sign-in', () => {
    const PAGE = { from: 'page' as const };
    const TERMINAL = {
      from: 'terminal' as const,
      reason:
        'This ChatGPT sign-in is also your own command line sign-in on this computer, so Guildwise does not remove it.',
      step: 'Run `codex logout` in a terminal on this computer.',
    };
    const signedIn = () =>
      buildAiRuntimeTiles({
        capabilities: CAPS,
        runtimes: [
          { id: 'claude-code', version: '2.1.0', available: true, accounts: [info('main')] },
          {
            id: 'codex',
            version: '0.163.0',
            available: true,
            accounts: [info('main', { email: 'me@x.test' })],
          },
          {
            id: 'gemini',
            version: '0.1.0',
            available: true,
            accounts: [info('main', { email: 'me@g.test' })],
          },
          { id: 'direct-model', version: 'v', available: true, keys: [] },
        ] as never,
      });
    const AGENTS = [
      { scope: 'codex', agentId: ID(31), name: 'Ada' },
      { scope: 'codex', agentId: ID(32), name: 'Grace' },
      { scope: 'gemini', agentId: ID(33), name: 'Linus' },
    ];

    for (const [service, kind, mine, other] of [
      ['chatgpt', 'codex', 'Ada, Grace', 'Linus'],
      ['gemini', 'gemini', 'Linus', 'Ada'],
    ] as const) {
      it(`${service}: Disconnect asks first, naming the agents that use it; Cancel sends nothing; confirming signs it out and the row updates`, async () => {
        srv.page[WS] = makePage(WS, [st({ kind, account: 'me@x.test', signOut: PAGE })]);
        srv.tiles[WS] = signedIn();
        srv.agents = AGENTS;
        const user = userEvent.setup();
        renderIt();
        const r = await row(service);
        await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
        await user.click(await toggle(service));
        const disconnect = await screen.findByTestId(`ai-disconnect-${kind}-main`);
        // the runner may sign it out: no terminal line
        expect(screen.queryByTestId(`ai-${WS}-${service}-terminal`)).toBeNull();

        await user.click(disconnect);
        const agents = await screen.findByTestId('ai-disconnect-agents');
        expect(agents).toHaveTextContent(mine);
        expect(agents).not.toHaveTextContent(other);
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(callTo('POST', '/integrations/remove')).toBeUndefined();

        await user.click(screen.getByTestId(`ai-disconnect-${kind}-main`));
        srv.page[WS] = makePage(WS, [st({ kind, state: 'not_connected' })]);
        srv.tiles[WS] = noneTiles();
        await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
        await waitFor(() => expect(callTo('POST', '/integrations/remove')).toBeDefined());
        expect(callTo('POST', '/integrations/remove')?.body).toMatchObject({ kind, instance: '' });
        await waitFor(() => expect(r).toHaveAttribute('data-state', 'not_connected'));
        expect(
          await screen.findByText(
            `Main ${service === 'chatgpt' ? 'ChatGPT' : 'Gemini'} account disconnected`,
          ),
        ).toBeInTheDocument();
      });
    }

    it('no agent on the computer: the confirmation says so', async () => {
      srv.page[WS] = makePage(WS, [st({ kind: 'codex', signOut: PAGE })]);
      srv.tiles[WS] = signedIn();
      const user = userEvent.setup();
      renderIt();
      await user.click(await toggle('chatgpt'));
      await user.click(await screen.findByTestId('ai-disconnect-codex-main'));
      expect(await screen.findByTestId('ai-disconnect-agents')).toHaveTextContent(
        'No agent uses it right now.',
      );
    });

    it('also the person’s own sign-in: no Disconnect, the reason and the one step instead', async () => {
      srv.page[WS] = makePage(WS, [st({ kind: 'codex', account: 'me@x.test', signOut: TERMINAL })]);
      srv.tiles[WS] = signedIn();
      const user = userEvent.setup();
      renderIt();
      await user.click(await toggle('chatgpt'));
      const note = await screen.findByTestId('ai-signout-codex-main');
      expect(note).toHaveTextContent('also your own command line sign-in');
      expect(note.querySelector('code')).toHaveTextContent('codex logout');
      expect(screen.queryByTestId('ai-disconnect-codex-main')).toBeNull();
      expect(screen.queryByTestId(`ai-${WS}-chatgpt-terminal`)).toBeNull();
    });

    it('a refusal from the runner shows its reason and step, not an error', async () => {
      srv.page[WS] = makePage(WS, [st({ kind: 'codex', account: 'me@x.test', signOut: PAGE })]);
      srv.tiles[WS] = signedIn();
      srv.request = {
        state: 'failed',
        error: `${TERMINAL.reason} ${TERMINAL.step}`,
        status: st({ kind: 'codex', signOut: TERMINAL }),
      };
      const user = userEvent.setup();
      renderIt();
      await user.click(await toggle('chatgpt'));
      await user.click(await screen.findByTestId('ai-disconnect-codex-main'));
      await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
      expect(await screen.findByTestId('ai-signout-codex-main')).toHaveTextContent('codex logout');
      expect(screen.queryByTestId('ai-disconnect-codex-main')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('an older runner that gives no answer: the terminal line stays and there is no Disconnect', async () => {
      srv.page[WS] = makePage(WS, [st({ kind: 'gemini', account: 'me@g.test' })]);
      srv.tiles[WS] = signedIn();
      const user = userEvent.setup();
      renderIt();
      await user.click(await toggle('gemini'));
      expect(await screen.findByTestId(`ai-${WS}-gemini-terminal`)).toHaveTextContent('terminal on Desk');
      expect(screen.queryByTestId('ai-disconnect-gemini-main')).toBeNull();
      expect(screen.queryByTestId('ai-signout-gemini-main')).toBeNull();
    });
  });

  it('Model keys: Connect opens Set key, the key is sealed, Remove deletes it and the row updates', async () => {
    const user = userEvent.setup();
    renderIt();
    const r = await row('keys');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'not_connected'));
    await user.click(await toggle('keys'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/Set the .* key/);
    const input = within(dialog).getByTestId(/^ai-key-key-/);
    await user.type(input, SECRET);
    await user.click(within(dialog).getByTestId('ai-key-save'));
    await waitFor(() =>
      expect(srv.calls.find((c) => c.method === 'PUT' && c.url.includes('/providers/'))).toBeDefined(),
    );
    const put = srv.calls.find((c) => c.method === 'PUT' && c.url.includes('/providers/'));
    expect(typeof put?.body?.ciphertext).toBe('string');
    expect(JSON.stringify(srv.calls)).not.toContain(SECRET);

    srv.tiles[WS] = fullTiles();
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'), { timeout: 8000 });
    await user.click(await screen.findByTestId('ai-remove-openai-main'));
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(callTo('DELETE', '/providers/openai')).toBeDefined());
  }, 20_000);
});

describe('Settings > AI accounts: rights', () => {
  it.each([false, true])(
    'another member’s computer is read-only (canManage %s) and none of its own data is asked for',
    async (canManage) => {
      srv.health = [health({ canManage })];
      renderIt();
      const card = await screen.findByTestId(`ai-computer-${OTHER}`);
      expect(card).toHaveAttribute('data-mine', 'false');
      expect(await within(card).findByTestId(`ai-record-${OTHER}`)).toHaveTextContent(
        'Claude signed in as ben@x.test.',
      );
      expect(card).toHaveTextContent('set up by Ben');
      expect(within(card).queryAllByRole('button')).toHaveLength(0);
      await screen.findByTestId(`ai-computer-${WS}`);
      expect(srv.calls.some((c) => c.url.includes(`/workstations/${OTHER}/`))).toBe(false);
    },
  );
});
