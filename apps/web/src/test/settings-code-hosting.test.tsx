import type { HealthComputer } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui.tsx';
import { SettingsCode } from '../pages/settings/SettingsSections.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WS = ID(10);
const OTHER = ID(20);
const WS2 = ID(11);
const NOW = new Date().toISOString();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface Srv {
  own: unknown[] | 'fail';
  ws: unknown[];
  page: Record<string, unknown> | 'fail';
  health: HealthComputer[] | 'fail';
  calls: Array<{ method: string; url: string; body?: Record<string, unknown> }>;
}
let srv: Srv;

const summary = (over: Record<string, unknown> = {}) => ({
  id: WS,
  name: 'Hlt Up',
  connected: true,
  lastSeenAt: NOW,
  needsAttention: 0,
  total: 5,
  ...over,
});
const makePage = (
  integrations: unknown[] = [],
  runner: Record<string, unknown> = {},
  over: Record<string, unknown> = {},
) => ({
  workstation: { id: WS, name: 'Hlt Up' },
  key: null,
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
  ...over,
});
const gh = (over: Record<string, unknown> = {}) => ({
  kind: 'github',
  instance: 'github.com',
  state: 'connected',
  account: 'octo',
  checkedAt: NOW,
  scope: 'machine',
  ...over,
});
const wsDto = (git: unknown[]) => ({
  id: WS,
  userId: ID(1),
  name: 'Hlt Up',
  connected: true,
  git: { connections: git },
});
const ghConn = {
  provider: 'github',
  host: 'github.com',
  state: 'connected',
  account: 'octo',
  checkedAt: NOW,
  access: {
    limit: { mode: 'all', repos: [] },
    createdCount: 0,
    owners: ['octo'],
    connectedVia: 'private',
  },
};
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
    checks: [{ id: 'git-host-sign-in', title: 'Code hosting', detail: 'GitHub connected.', state: 'ok' }],
  },
  preflightSupport: 'yes',
  check: { state: 'idle', requestedAt: null },
  agentsWorking: 0,
  agentCount: 0,
  waiting: null,
  ...over,
});

/** Holds back the computers list (and so their git connections) until released. */
let holdWs: Promise<void> | null = null;

beforeEach(() => {
  holdWs = null;
  srv = { own: [summary()], ws: [wsDto([])], page: makePage(), health: [], calls: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      srv.calls.push({
        method,
        url,
        ...(init.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
      });
      if (method === 'POST') return json({ id: ID(900), state: 'pending' }, 202);
      if (url === '/api/auth/me') return json({ user: { id: ID(1) }, features: {} });
      if (url === '/api/integrations/workstations')
        return srv.own === 'fail' ? json({ error: 'boom' }, 500) : json({ workstations: srv.own });
      if (url === '/api/workstations') {
        if (holdWs) await holdWs;
        return json({ workstations: srv.ws });
      }
      if (url === `/api/workstations/${WS}/integrations`)
        return srv.page === 'fail' ? json({ error: 'boom' }, 500) : json(srv.page);
      if (url === `/api/workstations/${WS2}/integrations`)
        return json({ ...makePage([gh()]), workstation: { id: WS2, name: 'Second' } });
      if (url === '/api/org/health')
        return srv.health === 'fail'
          ? json({ error: 'boom' }, 500)
          : json({ computers: srv.health, devices: { phones: 0, watches: 0 } });
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function renderIt(path = '/settings/code') {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <SettingsCode />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const row = (host: string) => screen.findByTestId(`code-${WS}-${host}`);
const posts = () => srv.calls.filter((c) => c.method === 'POST');

describe('Settings > Code hosting: deep links from the old setup places', () => {
  it('?computer&service=gitlab&connect=1 opens the GitLab row of that computer with the Connect dialog', async () => {
    renderIt(`/settings/code?computer=${WS}&service=gitlab&connect=1`);
    const r = await row('gitlab');
    expect(within(r).getByTestId(`code-${WS}-gitlab-toggle`)).toHaveTextContent('Hide');
    expect(await screen.findByTestId('connect-dialog-gitlab')).toBeInTheDocument();
    expect(
      within(await row('bitbucket-cloud')).getByTestId(`code-${WS}-bitbucket-cloud-toggle`),
    ).not.toHaveTextContent('Hide');
  });

  it('a link to a connected host waits for its state and opens Manage, never the Connect dialog', async () => {
    let release = () => {};
    holdWs = new Promise<void>((r) => {
      release = r;
    });
    srv.ws = [
      wsDto([
        { provider: 'gitlab', host: 'gitlab.com', state: 'connected', account: 'octo', checkedAt: NOW },
      ]),
    ];
    renderIt(`/settings/code?computer=${WS}&service=gitlab`);
    const r = await row('gitlab');
    // the integrations are in, the git connections not yet: the row waits
    expect(r).toHaveAttribute('data-state', 'not_connected');
    expect(within(r).getByTestId(`code-${WS}-gitlab-toggle`)).not.toHaveTextContent('Hide');
    expect(screen.queryByTestId('connect-dialog-gitlab')).toBeNull();
    release();
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    await waitFor(() => expect(within(r).getByTestId(`code-${WS}-gitlab-toggle`)).toHaveTextContent('Hide'));
    expect(screen.queryByTestId('connect-dialog-gitlab')).toBeNull();
  });

  it('a link to a host not set up opens Connect once its state is known', async () => {
    let release = () => {};
    holdWs = new Promise<void>((r) => {
      release = r;
    });
    renderIt(`/settings/code?computer=${WS}&service=gitlab`);
    const r = await row('gitlab');
    expect(screen.queryByTestId('connect-dialog-gitlab')).toBeNull();
    release();
    expect(await screen.findByTestId('connect-dialog-gitlab')).toBeInTheDocument();
    expect(within(r).getByTestId(`code-${WS}-gitlab-toggle`)).toHaveTextContent('Hide');
  });

  it('?service=github with one own computer opens its GitHub row', async () => {
    renderIt('/settings/code?service=github');
    const r = await row('github');
    expect(within(r).getByTestId(`code-${WS}-github-toggle`)).toHaveTextContent('Hide');
  });

  it('an id that is not an own computer opens nothing and makes no request for it', async () => {
    srv.page = makePage([gh()]);
    srv.ws = [wsDto([ghConn])];
    renderIt(`/settings/code?computer=${OTHER}&service=gitlab&connect=1`);
    const r = await row('gitlab');
    expect(within(r).getByTestId(`code-${WS}-gitlab-toggle`)).not.toHaveTextContent('Hide');
    expect(screen.queryByTestId('connect-dialog-gitlab')).toBeNull();
    expect(srv.calls.some((c) => c.url.includes(OTHER))).toBe(false);
  });

  it('?github=<id> with two own computers scrolls to that one and opens only its GitHub questions', async () => {
    const before = Element.prototype.scrollIntoView;
    const spy = vi.fn();
    Element.prototype.scrollIntoView = spy;
    srv.own = [summary(), summary({ id: WS2, name: 'Second' })];
    srv.page = makePage([gh()]);
    srv.ws = [wsDto([ghConn]), { ...wsDto([ghConn]), id: WS2, name: 'Second' }];
    renderIt(`/settings/code?github=${WS}`);
    const mine = await row('github');
    await waitFor(() =>
      expect(within(mine).getByTestId(`code-${WS}-github-toggle`)).toHaveTextContent('Hide'),
    );
    expect(await within(mine).findByTestId('github-access')).toBeInTheDocument();
    const other = await screen.findByTestId(`code-${WS2}-github`);
    await waitFor(() => expect(other).toHaveAttribute('data-state', 'connected'));
    expect(within(other).getByTestId(`code-${WS2}-github-toggle`)).not.toHaveTextContent('Hide');
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy.mock.contexts.some((el) => (el as Element).id === `code-computer-${WS}`)).toBe(true);
    Element.prototype.scrollIntoView = before;
  });
});

describe('Settings > Code hosting: states', () => {
  it('shows GitHub as connected with the account and the access card, without visiting another page', async () => {
    srv.page = makePage([gh()]);
    srv.ws = [wsDto([ghConn])];
    renderIt();
    const r = await row('github');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    expect(within(r).getAllByText('Connected').length).toBeGreaterThan(0);
    expect(r).toHaveTextContent('octo');
    expect(await screen.findByTestId('github-access')).toHaveTextContent('Where may the team work?');
    expect(screen.queryByText('Sign in once. No keys to make.')).toBeNull();
  });

  it('lists the five services of a computer, in order, and offers Connect on those not set up', async () => {
    renderIt();
    const card = await screen.findByTestId(`code-computer-${WS}`);
    await waitFor(() => expect(card.querySelector('ul')).not.toBeNull());
    const list = card.querySelector('ul');
    const hosts = [...(list?.querySelectorAll(':scope > li') ?? [])].map((li) =>
      li.getAttribute('data-testid'),
    );
    expect(hosts).toEqual(
      ['github', 'gitlab', 'bitbucket-cloud', 'azure-devops', 'ssh'].map((h) => `code-${WS}-${h}`),
    );
    expect(within(card).getByText('Guildwise app 1.12.0')).toBeInTheDocument();
    expect(within(card).queryByText(/runner 1\.12\.0/)).toBeNull();
    for (const h of ['github', 'gitlab', 'bitbucket-cloud', 'azure-devops', 'ssh']) {
      const r = await row(h);
      expect(r).toHaveAttribute('data-state', 'not_connected');
      expect(r).toHaveTextContent('Not connected');
      expect(screen.getByTestId(`code-${WS}-${h}-toggle`)).toHaveTextContent('Connect');
    }
  });

  it('says Not signed in. Click Connect to sign in here. for a not-connected GitHub, GitLab, Bitbucket and Azure DevOps', async () => {
    const off = (kind: string, instance: string, detail: string) => ({
      kind,
      instance,
      state: 'not_connected',
      checkedAt: NOW,
      scope: 'machine',
      detail,
    });
    srv.page = makePage([
      off('gitlab', 'gitlab.com', 'Run `guildwise-runner-uat git-connect gitlab` on this computer.'),
      off('bitbucket-cloud', 'bitbucket.org', 'Run `guildwise-runner-uat git-connect bitbucket-cloud`.'),
      off('azure-devops', 'dev.azure.com', 'Run `guildwise-runner-uat git-connect azure-devops`.'),
    ]);
    srv.ws = [
      wsDto([
        {
          provider: 'github',
          host: 'github.com',
          state: 'not_connected',
          checkedAt: NOW,
          detail:
            'Run `gh auth login --web` (or `guildwise-runner-uat git-connect github`) on this workstation.',
        },
      ]),
    ];
    renderIt();
    for (const h of ['github', 'gitlab', 'bitbucket-cloud', 'azure-devops']) {
      const r = await row(h);
      await waitFor(() => expect(r).toHaveAttribute('data-state', 'not_connected'));
      const detail = await screen.findByTestId(`code-${WS}-${h}-detail`);
      expect(detail).toHaveTextContent(/^Not signed in\. Click Connect to sign in here\.$/);
      expect(r.textContent).not.toMatch(/`|gh auth|git-connect|workstation/);
      expect(screen.getByTestId(`code-${WS}-${h}-toggle`)).toHaveTextContent('Connect');
    }
  });

  it('says the saved sign-in was refused, with Needs attention, for a refused GitLab and Azure DevOps', async () => {
    srv.page = makePage([
      {
        kind: 'gitlab',
        instance: 'gitlab.com',
        state: 'refused',
        checkedAt: NOW,
        scope: 'workstation',
        detail: 'The saved token was refused (HTTP 401: 401 Unauthorized).',
      },
    ]);
    srv.ws = [
      wsDto([
        {
          provider: 'azure-devops',
          host: 'dev.azure.com',
          state: 'not_connected',
          problem: 'token_refused',
          checkedAt: NOW,
          detail: 'Azure DevOps refused the credential for acme (HTTP 401).',
        },
      ]),
    ];
    renderIt();
    for (const h of ['gitlab', 'azure-devops']) {
      const r = await row(h);
      await waitFor(() => expect(r).toHaveAttribute('data-state', 'attention'));
      expect(r).toHaveTextContent('Needs attention');
      const detail = await screen.findByTestId(`code-${WS}-${h}-detail`);
      expect(detail).toHaveTextContent(/^The saved sign-in was refused\. Click Connect to sign in again\.$/);
      expect(r).not.toHaveTextContent('Not signed in');
    }
  });

  it('an unreachable host needs attention and is not called not signed in', async () => {
    srv.page = makePage([
      {
        kind: 'gitlab',
        instance: 'gitlab.com',
        state: 'unavailable',
        checkedAt: NOW,
        scope: 'workstation',
        detail:
          'Could not reach gitlab.com to check the saved token (fetch failed). Git itself may still work.',
      },
    ]);
    renderIt();
    const r = await row('gitlab');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'attention'));
    expect(r).toHaveTextContent('Needs attention');
    expect(r).not.toHaveTextContent('Not signed in');
    expect(r).not.toHaveTextContent('refused');
  });

  it('marks an offline computer, keeps its last known state and disables the actions', async () => {
    srv.own = [summary({ connected: false, lastSeenAt: '2026-12-01T10:00:00.000Z' })];
    srv.page = makePage([gh()], { connected: false });
    srv.ws = [wsDto([ghConn])];
    renderIt();
    const card = await screen.findByTestId(`code-computer-${WS}`);
    expect(await within(card).findByText('Offline')).toBeInTheDocument();
    expect(card).toHaveTextContent('Last seen');
    expect(await screen.findByTestId('code-offline')).toHaveTextContent('Hlt Up is offline');
    const r = await row('github');
    expect(r).toHaveAttribute('data-state', 'connected');
    expect(await screen.findByTestId('github-disconnect')).toBeDisabled();
  });

  it('shows an error inside the computer card when its code hosts cannot be loaded', async () => {
    srv.page = 'fail';
    renderIt();
    const card = await screen.findByTestId(`code-computer-${WS}`);
    expect(await within(card).findByRole('button', { name: /try again/i })).toBeInTheDocument();
    expect(card.querySelectorAll('li[data-state]').length).toBe(0);
  });

  it('shows one page error, not an empty frame, when both lists fail', async () => {
    srv.own = 'fail';
    srv.health = 'fail';
    renderIt();
    expect(await screen.findByTestId('code-error')).toBeInTheDocument();
    expect(screen.queryByText('Sign in once. No keys to make.')).toBeNull();
  });

  it('keeps the other computers when only the own list fails', async () => {
    srv.own = 'fail';
    srv.health = [health()];
    renderIt();
    expect(await screen.findByTestId(`code-computer-${OTHER}`)).toBeInTheDocument();
    expect(
      await within(screen.getByTestId('code-own')).findByRole('button', { name: /try again/i }),
    ).toBeInTheDocument();
  });

  it('says so when there is no computer yet, with a link to add one', async () => {
    srv.own = [];
    renderIt();
    expect(await screen.findByTestId('code-empty')).toHaveTextContent('No computer yet');
    expect(screen.getByRole('link', { name: 'Add a computer' })).toHaveAttribute(
      'href',
      '/settings/computers?add=1',
    );
  });

  it('tells an old runner that the states are read-only', async () => {
    srv.page = makePage([], { integrationsVersion: null }, { legacy: true });
    renderIt();
    expect(await screen.findByTestId('code-old-runner')).toHaveTextContent('read-only');
  });
});

describe('Settings > Code hosting: actions', () => {
  it('GitHub: Connect signs in with a code, Disconnect removes the sign-in', async () => {
    renderIt();
    await userEvent.click(await screen.findByTestId(`code-${WS}-github-toggle`));
    await userEvent.click(await screen.findByTestId('github-connect'));
    await waitFor(() =>
      expect(posts().find((c) => c.url.endsWith('/integrations/sessions'))?.body).toEqual({
        kind: 'github',
        instance: 'github.com',
        method: 'device',
      }),
    );
  });

  it('GitHub: Disconnect posts the remove request', async () => {
    srv.page = makePage([gh()]);
    srv.ws = [wsDto([ghConn])];
    renderIt();
    await userEvent.click(await screen.findByTestId('github-disconnect'));
    await waitFor(() => {
      const c = posts().find((p) => p.url.endsWith('/integrations/remove'));
      expect(c?.body).toMatchObject({ kind: 'github', instance: 'github.com' });
    });
  });

  it('GitHub: the access card saves where the team may work', async () => {
    srv.page = makePage([gh()]);
    srv.ws = [wsDto([ghConn])];
    renderIt();
    await userEvent.click(await screen.findByTestId('github-limit-created'));
    await userEvent.click(await screen.findByTestId('github-access-save'));
    await waitFor(() => expect(posts().some((c) => c.url.endsWith('/github-access'))).toBe(true));
  });

  it('GitLab: Connect opens the connect dialog, Remove asks first and then removes', async () => {
    renderIt();
    await userEvent.click(await screen.findByTestId(`code-${WS}-gitlab-toggle`));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('GitLab: Remove of a connected host confirms and posts the remove request', async () => {
    srv.page = makePage([gh({ kind: 'gitlab', instance: 'gitlab.com', account: 'glab' })]);
    renderIt();
    const r = await row('gitlab');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    await userEvent.click(screen.getByTestId(`code-${WS}-gitlab-toggle`));
    await userEvent.click(await within(r).findByRole('button', { name: 'Remove' }));
    await userEvent.click(
      await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Remove' }),
    );
    await waitFor(() => {
      const c = posts().find((p) => p.url.endsWith('/integrations/remove'));
      expect(c?.body).toMatchObject({ kind: 'gitlab' });
    });
  });

  it('SSH: "Stop using SSH" confirms, says the key stays, and switches new clones back', async () => {
    srv.page = makePage();
    srv.ws = [
      wsDto([
        {
          ...ghConn,
          access: undefined,
          ssh: { defaultMethod: 'ssh', key: 'generated', check: { state: 'ok', checkedAt: NOW } },
        },
      ]),
    ];
    renderIt();
    const r = await row('ssh');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    await userEvent.click(screen.getByTestId(`code-${WS}-ssh-toggle`));
    await userEvent.click(await screen.findByTestId('ssh-stop-github'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('The key stays on Hlt Up');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stop using SSH' }));
    await waitFor(() => {
      const c = posts().find((p) => p.url.endsWith('/git/ssh'));
      expect(c?.body).toMatchObject({ action: 'save', defaultMethod: 'https', provider: 'github' });
    });
  });

  it('the shown state updates after the action', async () => {
    srv.page = makePage([gh()]);
    srv.ws = [wsDto([ghConn])];
    renderIt();
    const r = await row('github');
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'connected'));
    srv.page = makePage([
      gh({
        state: 'not_connected',
        account: undefined,
        checkedAt: new Date(Date.now() + 5000).toISOString(),
      }),
    ]);
    srv.ws = [
      wsDto([
        {
          ...ghConn,
          state: 'not_connected',
          checkedAt: new Date(Date.now() + 5000).toISOString(),
          access: undefined,
        },
      ]),
    ];
    await userEvent.click(await screen.findByTestId('github-disconnect'));
    await waitFor(() => expect(r).toHaveAttribute('data-state', 'not_connected'), { timeout: 8000 });
  }, 12000);
});

describe('Settings > Code hosting: rights', () => {
  it("shows another member's computer read-only, with their record and who set it up", async () => {
    srv.health = [health()];
    renderIt();
    const card = await screen.findByTestId(`code-computer-${OTHER}`);
    expect(card).toHaveAttribute('data-mine', 'false');
    expect(await screen.findByTestId(`code-record-${OTHER}`)).toHaveTextContent('GitHub connected.');
    expect(card).toHaveTextContent('set up by Ben');
    expect(within(card).queryAllByRole('button')).toHaveLength(0);
    expect(srv.calls.some((c) => c.url.includes(`/workstations/${OTHER}`))).toBe(false);
  });

  it('keeps it read-only for an Owner or Admin who can manage it', async () => {
    srv.health = [health({ canManage: true })];
    renderIt();
    const card = await screen.findByTestId(`code-computer-${OTHER}`);
    expect(within(card).queryAllByRole('button')).toHaveLength(0);
    expect(within(card).queryAllByRole('link')).toHaveLength(0);
  });

  it('does not list the own computer twice', async () => {
    srv.health = [health({ id: WS, mine: true })];
    renderIt();
    await screen.findByTestId(`code-computer-${WS}`);
    expect(screen.getAllByTestId(`code-computer-${WS}`)).toHaveLength(1);
  });

  it("says the owner can sign in on another member's computer, never the check's command, and offers nothing to click", async () => {
    const failing = (state: 'needs_you' | 'failed', ownerName = 'Ben') =>
      health({
        ownerName,
        preflight: {
          checkedAt: NOW,
          checks: [
            {
              id: 'git-host-sign-in',
              title: 'Code hosting',
              detail:
                'Run `gh auth login --web` (or `guildwise-runner git-connect github`) on this computer.',
              state,
            },
          ],
        },
      });
    srv.health = [failing('needs_you')];
    renderIt();
    const card = await screen.findByTestId(`code-computer-${OTHER}`);
    const record = await screen.findByTestId(`code-record-${OTHER}`);
    expect(record).toHaveTextContent('Not signed in. Ben can sign in on this computer.');
    expect(card.textContent).not.toMatch(/`|gh |git-connect|Click Connect/);
    expect(within(card).queryAllByRole('button')).toHaveLength(0);
    expect(within(card).queryAllByRole('link')).toHaveLength(0);
  });

  it("names the owner of this computer when another member's computer has no owner name", async () => {
    srv.health = [
      health({
        ownerName: '',
        preflight: {
          checkedAt: NOW,
          checks: [
            {
              id: 'git-host-sign-in',
              title: 'Code hosting',
              detail: 'Run `gh auth login --web` on this computer.',
              state: 'failed',
            },
          ],
        },
      }),
    ];
    renderIt();
    const record = await screen.findByTestId(`code-record-${OTHER}`);
    expect(record).toHaveTextContent('Needs attention. The owner of this computer can sign in.');
    expect(record.textContent).not.toMatch(/`|gh /);
  });

  it('says it has no record when a computer has not reported yet', async () => {
    srv.health = [health({ preflight: null })];
    renderIt();
    expect(await screen.findByText('Not reported yet.')).toBeInTheDocument();
  });
});
