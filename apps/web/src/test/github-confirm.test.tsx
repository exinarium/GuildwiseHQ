import {
  type GitConnection,
  type GitHubAccessFacts,
  type IntegrationKind,
  integrationKind,
  type ProjectRepoDto,
} from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitConnectionsPanel } from '../components/GitConnections.tsx';
import { GitHubAfterSignIn } from '../components/github/GitHubAfterSignIn.tsx';
import { GitHubConnect } from '../components/github/GitHubConnect.tsx';
import { ConnectDialog } from '../components/integrations/ConnectDialog.tsx';
import { IntegrationTile } from '../components/integrations/IntegrationTile.tsx';
import { RepoSetupStatus } from '../components/RepoSetupStatus.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { githubAccessLink, githubAccessUnconfirmed, githubConnectionOf } from '../lib/integrations.ts';
import { SettingsCode } from '../pages/settings/SettingsSections.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WS = ID(10);
const WS2 = ID(11);
const SID = ID(900);
const NOW = '2026-12-16T10:00:00.000Z';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const access = (over: Partial<GitHubAccessFacts> = {}): GitHubAccessFacts => ({
  limit: { mode: 'created', repos: [] },
  createdCount: 0,
  defaultOwner: 'sam-okafor',
  owners: ['sam-okafor', 'pawsome-studio'],
  commitAs: { name: 'Sam Okafor', email: '7+sam-okafor@users.noreply.github.com', source: 'profile' },
  connectedVia: 'private',
  ...over,
});
const conn = (a?: GitHubAccessFacts, over: Partial<GitConnection> = {}): GitConnection => ({
  provider: 'github',
  host: 'github.com',
  state: 'connected',
  account: 'sam-okafor',
  checkedAt: NOW,
  ...(a ? { access: a } : {}),
  ...over,
});
const station = (id: string, name: string, connections: GitConnection[]) => ({
  id,
  userId: ID(1),
  name,
  status: 'active',
  connected: true,
  runtimes: [],
  repos: [],
  git: { connections, checkedAt: NOW },
});
const sessionReq = (state: string) => ({
  id: SID,
  op: 'session',
  kind: 'github',
  instance: 'github.com',
  method: 'device',
  state,
  prompt: null,
  status:
    state === 'connected'
      ? {
          kind: 'github',
          instance: 'github.com',
          state: 'connected',
          account: 'sam-okafor',
          checkedAt: NOW,
          scope: 'machine',
        }
      : null,
  error: null,
  createdAt: NOW,
  updatedAt: NOW,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
});

let session: ReturnType<typeof sessionReq>;
let workstations: unknown[];
let calls: { method: string; url: string; body?: unknown }[];

beforeEach(() => {
  calls = [];
  session = sessionReq('starting');
  workstations = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url.endsWith(`/integrations/requests/${SID}`)) return json(session);
      if (url === '/api/workstations') return json({ workstations });
      if (url === '/api/auth/me') return json({ user: { id: ID(1) }, features: {} });
      if (url === '/api/integrations/workstations')
        return json({
          workstations: (workstations as { id: string; name: string }[]).map((w) => ({
            id: w.id,
            name: w.name,
            connected: true,
            lastSeenAt: NOW,
            needsAttention: 0,
            total: 5,
          })),
        });
      const page = /^\/api\/workstations\/([^/]+)\/integrations$/.exec(url);
      if (page && method === 'GET') {
        const w = (workstations as { id: string; name: string }[]).find((x) => x.id === page[1]);
        return json({
          workstation: { id: page[1], name: w?.name ?? '' },
          key: null,
          serverTime: NOW,
          runner: {
            connected: true,
            version: '1.12.0',
            integrationsVersion: 1,
            policy: { allowWeb: true, primaryPairing: true, machineScopeFromWeb: 'primary' },
          },
          integrations: [],
          activeSessions: [],
          legacy: false,
        });
      }
      if (url === '/api/org/health') return json({ computers: [], devices: { phones: 0, watches: 0 } });
      if (method === 'POST' && url.endsWith('/integrations/sessions'))
        return json({ id: SID, state: 'starting' }, 202);
      if (method === 'POST') return json({ id: 'x', state: 'pending' }, 202);
      return json({});
    }),
  );
  vi.stubGlobal('open', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const tree = (qc: QueryClient, ui: React.ReactNode, path = '/') => (
  <QueryClientProvider client={qc}>
    <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
  </QueryClientProvider>
);
const W = { id: WS, name: 'Sam’s PC', connected: true };
const saves = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/github-access'));

describe('helpers', () => {
  it('a connected GitHub sign-in with access facts and no confirmed answer is unconfirmed', () => {
    expect(githubAccessUnconfirmed(conn(access()))).toBe(true);
    expect(githubAccessUnconfirmed(conn(access({ confirmed: false })))).toBe(true);
    expect(githubAccessUnconfirmed(conn(access({ confirmed: true })))).toBe(false);
    // no facts (an older computer), not connected, or not GitHub: nothing to ask
    expect(githubAccessUnconfirmed(conn())).toBe(false);
    expect(githubAccessUnconfirmed(conn(access(), { state: 'not_connected' }))).toBe(false);
    expect(githubAccessUnconfirmed(conn(access(), { provider: 'gitlab' }))).toBe(false);
    expect(githubAccessUnconfirmed(undefined)).toBe(false);
  });

  it('links to Settings > Code hosting with the computer named, and finds the connection by host', () => {
    expect(githubAccessLink(WS)).toBe(`/settings/code?github=${WS}`);
    const w = {
      git: {
        connections: [conn(undefined, { host: 'ghe.example.com', state: 'not_connected' }), conn(access())],
        checkedAt: NOW,
      },
    };
    expect(githubConnectionOf(w)?.host).toBe('github.com');
    expect(githubConnectionOf(w, 'GHE.example.com')?.host).toBe('ghe.example.com');
    expect(githubConnectionOf(w, 'other.example.com')).toBeUndefined();
  });
});

describe('Workstations page: GitHub sign-in asks both questions', () => {
  it('after the sign-in both questions show with Skip; Skip sends nothing and leaves the line', async () => {
    const user = userEvent.setup();
    const qc = client();
    const view = render(tree(qc, <GitHubConnect w={W} />));
    await user.click(screen.getByTestId('github-connect'));
    session = sessionReq('connected');
    await screen.findByTestId('github-connected', {}, { timeout: 3000 });
    // the computer has not reported the new sign-in's accounts yet
    expect(screen.getByTestId('github-access-waiting')).toHaveTextContent(
      'Getting your GitHub accounts from Sam’s PC…',
    );
    // its next report: the safe default, not confirmed
    view.rerender(tree(qc, <GitHubConnect w={W} c={conn(access())} />));
    const card = screen.getByTestId('github-access');
    expect(within(card).getByText('Where may the team work?')).toBeInTheDocument();
    expect(within(card).getByText('Create new repositories in')).toBeInTheDocument();
    expect(screen.getByTestId('github-limit-created')).toBeChecked();
    await user.click(screen.getByTestId('github-access-skip'));
    expect(screen.queryByTestId('github-access')).toBeNull();
    expect(screen.getByTestId('github-confirm-line')).toHaveTextContent('Choose where the team may work');
    expect(saves()).toHaveLength(0);
    // the line brings the questions back
    await user.click(screen.getByTestId('github-confirm-line'));
    expect(screen.getByTestId('github-access')).toBeInTheDocument();
  });

  it('a re-sign-in of a confirmed connection still asks, and Skip leaves no line', async () => {
    const user = userEvent.setup();
    const qc = client();
    const view = render(tree(qc, <GitHubConnect w={W} />));
    await user.click(screen.getByTestId('github-connect'));
    session = sessionReq('connected');
    await screen.findByTestId('github-connected', {}, { timeout: 3000 });
    view.rerender(
      tree(
        qc,
        <GitHubConnect w={W} c={conn(access({ confirmed: true, limit: { mode: 'all', repos: [] } }))} />,
      ),
    );
    expect(screen.getByTestId('github-limit-all')).toBeChecked();
    await user.click(screen.getByTestId('github-access-skip'));
    expect(screen.queryByTestId('github-confirm-line')).toBeNull();
    expect(saves()).toHaveLength(0);
  });

  it('Manage on an old, never confirmed connection shows the line over the questions; Finish hides it', async () => {
    const user = userEvent.setup();
    render(tree(client(), <GitHubConnect w={W} c={conn(access())} />));
    expect(screen.getByTestId('github-confirm-line')).toBeInTheDocument();
    expect(screen.getByTestId('github-access')).toBeInTheDocument();
    // no Skip outside a sign-in: the questions stay in Manage
    expect(screen.queryByTestId('github-access-skip')).toBeNull();
    await user.click(screen.getByTestId('github-access-save'));
    await waitFor(() => expect(screen.queryByTestId('github-confirm-line')).toBeNull());
    expect(saves()[0]?.body).toEqual({
      host: 'github.com',
      limit: { mode: 'created', repos: [] },
      defaultOwner: 'sam-okafor',
    });
    // the questions stay on screen after Finish (they can be saved again)
    expect(screen.getByTestId('github-access')).toBeInTheDocument();
  });

  it('a confirmed connection shows no line', () => {
    render(tree(client(), <GitHubConnect w={W} c={conn(access({ confirmed: true }))} />));
    expect(screen.getByTestId('github-access')).toBeInTheDocument();
    expect(screen.queryByTestId('github-confirm-line')).toBeNull();
  });

  it('the Git hosts row shows the line for an unconfirmed connection and it opens the questions', async () => {
    const user = userEvent.setup();
    const w = station(WS, 'Desk', [conn(access())]);
    const view = render(tree(client(), <GitConnectionsPanel w={w as never} />));
    const row = screen.getByTestId('git-github');
    await user.click(within(row).getByTestId('github-confirm-line'));
    expect(within(row).getByTestId('github-access')).toBeInTheDocument();
    view.unmount();
    render(
      tree(
        client(),
        <GitConnectionsPanel w={station(WS, 'Desk', [conn(access({ confirmed: true }))]) as never} />,
      ),
    );
    expect(screen.queryByTestId('github-confirm-line')).toBeNull();
  });
});

describe('Integrations page: GitHub sign-in asks both questions', () => {
  const kind = integrationKind('github') as IntegrationKind;
  const ctx = {
    workstationId: WS,
    workstationName: 'Desk',
    page: {
      workstation: { id: WS, name: 'Desk' },
      key: null,
      serverTime: NOW,
      runner: { connected: true, version: '1.0.0', integrationsVersion: 1 },
      integrations: [],
      activeSessions: [],
      legacy: false,
    },
  };

  it('a finished device sign-in shows the questions in the dialog; Skip closes it and sends nothing', async () => {
    const user = userEvent.setup();
    session = sessionReq('connected');
    const onOpenChange = vi.fn();
    render(
      tree(
        client(),
        <ConnectDialog
          open
          onOpenChange={onOpenChange}
          ctx={ctx as never}
          kind={kind}
          instance="github.com"
          resumeSessionId={SID}
        />,
      ),
    );
    expect(await screen.findByTestId('session-result', {}, { timeout: 3000 })).toHaveTextContent('Connected');
    expect(await screen.findByTestId('github-after-sign-in-waiting')).toHaveTextContent(
      'Getting your GitHub accounts from Desk…',
    );
    // asked the computer once for its report
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith(`/workstations/${WS}/git/recheck`))).toBe(
      true,
    );
    workstations = [station(WS, 'Desk', [conn(access())])];
    const after = await screen.findByTestId('github-after-sign-in', {}, { timeout: 8000 });
    expect(await within(after).findByTestId('github-access', {}, { timeout: 8000 })).toBeInTheDocument();
    await user.click(within(after).getByTestId('github-access-skip'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(saves()).toHaveLength(0);
  }, 15_000);
});

describe('Integrations page: the GitHub tile', () => {
  const kind = integrationKind('github') as IntegrationKind;
  const ctx = {
    workstationId: WS,
    workstationName: 'Desk',
    page: {
      workstation: { id: WS, name: 'Desk' },
      key: null,
      serverTime: NOW,
      runner: { connected: true, version: '1.0.0', integrationsVersion: 1 },
      integrations: [],
      activeSessions: [],
      legacy: false,
    },
  };
  const status = {
    kind: 'github' as const,
    instance: 'github.com',
    state: 'connected' as const,
    account: 'sam-okafor',
    checkedAt: NOW,
    scope: 'machine' as const,
  };

  it('links an unconfirmed sign-in to Settings > Code hosting, and shows nothing once confirmed', async () => {
    workstations = [station(WS, 'Desk', [conn(access())])];
    const first = render(
      tree(
        client(),
        <IntegrationTile ctx={ctx as never} kind={kind} instance="github.com" status={status} />,
      ),
    );
    const box = await screen.findByTestId('tile-github-confirm');
    expect(within(box).getByTestId('github-confirm-line')).toHaveAttribute(
      'href',
      `/settings/code?github=${WS}`,
    );
    first.unmount();
    workstations = [station(WS, 'Desk', [conn(access({ confirmed: true }))])];
    render(
      tree(
        client(),
        <IntegrationTile ctx={ctx as never} kind={kind} instance="github.com" status={status} />,
      ),
    );
    await waitFor(() => expect(calls.filter((c) => c.url === '/api/workstations')).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId('tile-github-confirm')).toBeNull();
  });
});

describe('setup page: link to the questions', () => {
  const repo = (
    setup: ProjectRepoDto['setup'],
    remoteUrl = 'https://github.com/acme/app.git',
  ): ProjectRepoDto => ({
    id: ID(50),
    projectId: ID(2),
    name: 'app',
    remoteUrl,
    remoteUrlNormalized: remoteUrl.replace('https://', '').replace('.git', ''),
    workingBranch: null,
    removedAt: null,
    setup,
  });
  const row = (workstationId: string) => ({
    workstationId,
    workstationName: 'Laptop',
    state: 'cloned' as const,
    detail: null,
    localPath: '/x',
    updatedAt: NOW,
  });

  it('links to Settings > Code hosting for the computer the repository is set up on', async () => {
    workstations = [
      station(WS, 'Desk', [conn(access({ confirmed: true }))]),
      station(WS2, 'Laptop', [conn(access())]),
    ];
    render(tree(client(), <RepoSetupStatus projectId={ID(2)} canRetry repo={repo([row(WS2)])} />));
    const box = await screen.findByTestId('repo-setup-github-confirm-app');
    expect(within(box).getByTestId('github-confirm-line')).toHaveAttribute(
      'href',
      `/settings/code?github=${WS2}`,
    );
    expect(screen.getByTestId('repo-setup-app')).toHaveTextContent('on Laptop');
  });

  it('a repository not set up yet still gets the link (the connected computer)', async () => {
    workstations = [station(WS, 'Desk', [conn(access())])];
    render(tree(client(), <RepoSetupStatus projectId={ID(2)} canRetry repo={repo([])} />));
    expect(await screen.findByTestId('repo-setup-github-confirm-app')).toBeInTheDocument();
  });

  it('no link when the sign-in is confirmed, or the repository is not on GitHub', async () => {
    workstations = [station(WS, 'Desk', [conn(access({ confirmed: true }))])];
    const first = render(
      tree(client(), <RepoSetupStatus projectId={ID(2)} canRetry repo={repo([row(WS)])} />),
    );
    await waitFor(() => expect(calls.some((c) => c.url === '/api/workstations')).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId('github-confirm-line')).toBeNull();
    first.unmount();
    calls = [];
    workstations = [station(WS, 'Desk', [conn(access())])];
    render(
      tree(
        client(),
        <RepoSetupStatus
          projectId={ID(2)}
          canRetry
          repo={repo([row(WS)], 'https://gitlab.com/acme/app.git')}
        />,
      ),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId('github-confirm-line')).toBeNull();
    // a repository elsewhere does not even ask for the computers
    expect(calls.some((c) => c.url === '/api/workstations')).toBe(false);
  });
});

describe('Settings > Code hosting', () => {
  it('asks the two questions on the GitHub row of the computer; saving removes the line', async () => {
    const user = userEvent.setup();
    workstations = [station(WS, 'Desk', [conn(access())])];
    render(
      tree(
        client(),
        <ToastProvider>
          <SettingsCode />
        </ToastProvider>,
        '/settings/code',
      ),
    );
    expect(await screen.findByTestId('github-account')).toHaveTextContent('GitHub · sam-okafor');
    expect(await screen.findByTestId('github-confirm-line')).toBeInTheDocument();
    expect(await screen.findByTestId('github-limit-created')).toBeChecked();
    expect(screen.getByTestId('github-default-owner')).toHaveValue('sam-okafor');
    await user.click(screen.getByTestId('github-limit-all'));
    await user.selectOptions(screen.getByTestId('github-default-owner'), 'pawsome-studio');
    await user.click(screen.getByTestId('github-access-save'));
    await waitFor(() => expect(screen.queryByTestId('github-confirm-line')).toBeNull());
    expect(saves()[0]?.body).toEqual({
      host: 'github.com',
      limit: { mode: 'all', repos: [] },
      defaultOwner: 'pawsome-studio',
    });
  });

  it('a confirmed sign-in has no line and can still be changed', async () => {
    workstations = [station(WS, 'Desk', [conn(access({ confirmed: true }))])];
    render(
      tree(
        client(),
        <ToastProvider>
          <SettingsCode />
        </ToastProvider>,
        '/settings/code',
      ),
    );
    expect(await screen.findByTestId('github-access')).toBeInTheDocument();
    expect(screen.queryByTestId('github-confirm-line')).toBeNull();
  });

  it('with no GitHub sign-in the GitHub row offers Connect', async () => {
    workstations = [station(WS, 'Desk', [])];
    render(
      tree(
        client(),
        <ToastProvider>
          <SettingsCode />
        </ToastProvider>,
        '/settings/code',
      ),
    );
    const row = await screen.findByTestId(`code-${WS}-github`);
    expect(row).toHaveAttribute('data-state', 'not_connected');
    expect(within(row).getByTestId(`code-${WS}-github-toggle`)).toHaveTextContent('Connect');
  });
});

describe('after the sign-in: a refused GitHub access change', () => {
  it('shows the reason in plain words and keeps the questions open (onDone is not called)', async () => {
    const CMD = ID(777);
    workstations = [station(WS, 'Sam’s PC', [conn(access())])];
    const inner = (globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>).bind(
      globalThis,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        if (method === 'POST' && url.endsWith(`/workstations/${WS}/github-access`)) {
          calls.push({ method, url });
          return json({ ok: true, commandId: CMD }, 202);
        }
        if (url.endsWith(`/workstations/${WS}/github-access/${CMD}`))
          return json({ state: 'refused', reason: 'not_connected' });
        return inner(url, init);
      }),
    );
    const onDone = vi.fn();
    render(
      tree(
        client(),
        <GitHubAfterSignIn workstationId={WS} workstationName="Sam’s PC" host="github.com" onDone={onDone} />,
      ),
    );
    await userEvent.click(await screen.findByTestId('github-access-save'));
    const region = screen.getByTestId('github-access-status');
    await waitFor(() =>
      expect(region).toHaveTextContent(
        'GitHub is not connected on Sam’s PC. Connect it again, then try again.',
      ),
    );
    expect(region).not.toHaveTextContent('has not answered');
    expect(onDone).not.toHaveBeenCalled();
    expect(screen.getByTestId('github-access')).toBeInTheDocument();
  });
});
