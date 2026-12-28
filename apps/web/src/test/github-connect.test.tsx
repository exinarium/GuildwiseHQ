import type { GitConnection } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addKeyPage } from '../components/GitConnections.tsx';
import {
  deviceUrl,
  GitHubConnect,
  githubFailureOf,
  githubFailureWords,
} from '../components/github/GitHubConnect.tsx';

const WS = '0192f3a0-0000-7000-8000-000000000010';
const SID = '0192f3a0-0000-7000-8000-000000000900';
const NOW = '2026-12-16T10:00:00.000Z';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let session: Record<string, unknown>;
let calls: { method: string; url: string; body?: unknown }[];
/** The stamp of the workstation's last git report, as the workstation list carries it. */
let gitCheckedAt = NOW;

const sessionReq = (over: Record<string, unknown>) => ({
  id: SID,
  op: 'session',
  kind: 'github',
  instance: 'github.com',
  method: 'device',
  state: 'starting',
  prompt: null,
  status: null,
  error: null,
  createdAt: NOW,
  updatedAt: NOW,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  ...over,
});

beforeEach(() => {
  calls = [];
  gitCheckedAt = NOW;
  session = sessionReq({});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url.endsWith(`/integrations/requests/${SID}`)) return json(session);
      if (url === '/api/workstations')
        return json({
          workstations: [{ ...W, status: 'active', git: { connections: [], checkedAt: gitCheckedAt } }],
        });
      if (method === 'POST' && url.endsWith('/integrations/sessions'))
        return json({ id: SID, state: 'starting' }, 202);
      if (method === 'POST') return json({ id: 'x', state: 'pending' }, 202);
      return json({});
    }),
  );
  vi.stubGlobal('open', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

const W = { id: WS, name: 'Sam’s PC', connected: true };
const wrap = (c?: GitConnection) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <GitHubConnect w={W} {...(c ? { c } : {})} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('GitHubConnect', () => {
  it('not connected → code shown → approved → connected, without a reload', async () => {
    wrap();
    expect(screen.getByTestId('github-empty')).toHaveTextContent(
      'Approve in your browser. Takes about 20 seconds.',
    );
    await userEvent.click(screen.getByTestId('github-connect'));
    const begin = calls.find((c) => c.method === 'POST' && c.url.endsWith('/integrations/sessions'));
    expect(begin?.body).toEqual({ kind: 'github', instance: 'github.com', method: 'device' });
    session = sessionReq({
      state: 'awaiting_user',
      prompt: { url: 'https://github.com/login/device', userCode: '7K2M-Q9XD' },
    });
    expect(await screen.findByTestId('github-code', {}, { timeout: 3000 })).toHaveTextContent('7K2M-Q9XD');
    expect(screen.getByTestId('github-waiting')).toHaveTextContent('Waiting for GitHub…');
    await userEvent.click(screen.getByTestId('github-open'));
    expect(window.open).toHaveBeenCalledWith(
      'https://github.com/login/device?user_code=7K2M-Q9XD',
      '_blank',
      'noopener,noreferrer',
    );
    session = sessionReq({
      state: 'connected',
      status: {
        kind: 'github',
        instance: 'github.com',
        state: 'connected',
        account: 'sam-okafor',
        checkedAt: NOW,
        scope: 'machine',
      },
    });
    expect(await screen.findByTestId('github-connected', {}, { timeout: 3000 })).toHaveTextContent(
      'GitHub is connected',
    );
    expect(screen.getByTestId('github-account')).toHaveTextContent('sam-okafor');
  });

  it('cancel asks the runner to stop the sign-in', async () => {
    wrap();
    await userEvent.click(screen.getByTestId('github-connect'));
    session = sessionReq({ state: 'awaiting_user', prompt: { userCode: 'AAAA-BBBB' } });
    await userEvent.click(await screen.findByTestId('github-cancel', {}, { timeout: 3000 }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.url.endsWith(`/sessions/${SID}/cancel`))).toBe(true),
    );
  });

  it('a failed sign-in shows the drawn words and a retry', async () => {
    wrap();
    session = sessionReq({
      state: 'failed',
      error:
        'GitHub was not authorized. Nothing was connected. If that was a mistake, try again and choose Authorize.',
    });
    await userEvent.click(screen.getByTestId('github-connect'));
    const box = await screen.findByTestId('github-failed', {}, { timeout: 3000 });
    expect(box).toHaveAttribute('data-reason', 'denied');
    expect(box).toHaveTextContent('GitHub was not authorized.');
    expect(screen.getByTestId('github-retry')).toHaveTextContent('Try again');
  });

  it('connected shows Disconnect, which removes the sign-in on the computer', async () => {
    wrap({
      provider: 'github',
      host: 'github.com',
      state: 'connected',
      account: 'sam-okafor',
      checkedAt: NOW,
    });
    await userEvent.click(screen.getByTestId('github-disconnect'));
    await waitFor(() => {
      const r = calls.find((c) => c.url.endsWith('/integrations/remove'));
      expect(r?.body).toMatchObject({ kind: 'github', instance: 'github.com' });
    });
  });
});

describe('failed states', () => {
  it.each([
    ['expired', '', 'expired', 'Get a new code'],
    [
      'failed',
      'The code ran out before it was approved. Codes last a few minutes.',
      'expired',
      'Get a new code',
    ],
    ['cancelled', '', 'cancelled', 'Connect GitHub'],
    ['failed', "GitHub's sign-in tool is not on Sam’s PC yet.", 'gh_missing', 'Install it and try again'],
    ['failed', 'Sam’s PC could not reach GitHub. Check that it is online.', 'network', 'Try again'],
  ])('%s / %s → %s', (state, error, reason, button) => {
    const f = githubFailureOf(state, error);
    expect(f).toBe(reason);
    expect(githubFailureWords(f, 'Sam’s PC').button).toBe(button);
  });

  it('opens only an https device page and fills the code', () => {
    expect(deviceUrl('javascript:alert(1)', 'AB-CD')).toBe('https://github.com/login/device?user_code=AB-CD');
    expect(deviceUrl(undefined, undefined)).toBe('https://github.com/login/device');
  });
});

describe('SSH (advanced): the add-key page', () => {
  it('opens the host’s new-key page', () => {
    expect(addKeyPage('github')).toBe('https://github.com/settings/ssh/new');
    expect(addKeyPage('github', 'ghe.example.com')).toBe('https://ghe.example.com/settings/ssh/new');
    expect(addKeyPage('github', 'evil.com/x?')).toBe('https://github.com/settings/ssh/new');
    expect(addKeyPage('azure-devops')).toBeNull();
  });
});

describe('GitHubAccessCard (where the team may work)', () => {
  it('sends the limit and the default owner to the workstation', async () => {
    wrap({
      provider: 'github',
      host: 'github.com',
      state: 'connected',
      account: 'sam-okafor',
      checkedAt: NOW,
      access: {
        limit: { mode: 'created', repos: [] },
        createdCount: 1,
        defaultOwner: 'sam-okafor',
        owners: ['sam-okafor', 'pawsome-studio'],
        commitAs: { name: 'Sam Okafor', email: '7+sam-okafor@users.noreply.github.com', source: 'profile' },
        connectedVia: 'private',
      },
    });
    expect(screen.getByTestId('github-commit-as')).toHaveTextContent('Sam Okafor');
    await userEvent.click(screen.getByTestId('github-limit-all'));
    await userEvent.selectOptions(screen.getByTestId('github-default-owner'), 'pawsome-studio');
    await userEvent.click(screen.getByTestId('github-access-save'));
    await waitFor(() => {
      const r = calls.find((c) => c.url.endsWith(`/workstations/${WS}/github-access`));
      expect(r?.body).toEqual({
        host: 'github.com',
        limit: { mode: 'all', repos: [] },
        defaultOwner: 'pawsome-studio',
      });
    });
  });
});

describe('GitHubAccessCard: Finish waits for the computer', () => {
  const access = (mode: 'created' | 'all', owner = 'sam-okafor') => ({
    limit: { mode, repos: [] },
    createdCount: 1,
    defaultOwner: owner,
    owners: ['sam-okafor', 'pawsome-studio'],
    commitAs: {
      name: 'Sam Okafor',
      email: '7+sam-okafor@users.noreply.github.com',
      source: 'profile' as const,
    },
    connectedVia: 'private' as const,
  });
  const conn = (a: ReturnType<typeof access>): GitConnection => ({
    provider: 'github',
    host: 'github.com',
    state: 'connected',
    account: 'sam-okafor',
    checkedAt: NOW,
    access: a,
  });
  const qc = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (client: QueryClient, c: GitConnection) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <GitHubConnect w={W} c={c} />
      </MemoryRouter>
    </QueryClientProvider>
  );

  it('shows Saving… and "Saved on" only once the report carries the sent access', async () => {
    const client = qc();
    const view = render(tree(client, conn(access('created'))));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/workstations')).toBe(true));
    await userEvent.click(screen.getByTestId('github-limit-all'));
    await userEvent.click(screen.getByTestId('github-access-save'));
    const wait = screen.getByTestId('github-access-status');
    expect(wait).toHaveAttribute('role', 'status');
    expect(wait).toHaveTextContent('Saving…');
    expect(screen.getByTestId('github-access-save')).toBeDisabled();
    expect(screen.queryByText(/Asked the workstation/)).toBeNull();
    expect(wait).not.toHaveTextContent('Saved on');

    gitCheckedAt = '2026-12-16T10:01:00.000Z';
    view.rerender(tree(client, conn(access('all'))));
    await waitFor(() => expect(wait).toHaveTextContent('Saved on Sam’s PC.'), { timeout: 5000 });
  });

  it('a report with other access says the computer did not take the change and offers Try again', async () => {
    const client = qc();
    const view = render(tree(client, conn(access('created'))));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/workstations')).toBe(true));
    await userEvent.click(screen.getByTestId('github-limit-all'));
    await userEvent.click(screen.getByTestId('github-access-save'));
    gitCheckedAt = '2026-12-16T10:01:00.000Z';
    view.rerender(tree(client, conn(access('created'))));
    const notTaken = screen.getByTestId('github-access-status');
    await waitFor(() => expect(notTaken).toHaveTextContent('Sam’s PC did not take the change.'), {
      timeout: 5000,
    });
    expect(notTaken).not.toHaveTextContent('Saved on');
    await userEvent.click(within(notTaken).getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.url.endsWith(`/workstations/${WS}/github-access`))).toHaveLength(2),
    );
  });
});

describe('GitHubAccessCard: the status of the change', () => {
  const CMD = '0192f3a0-0000-7000-8000-000000000777';
  const access = (mode: 'created' | 'all') => ({
    limit: { mode, repos: [] },
    createdCount: 1,
    defaultOwner: 'sam-okafor',
    owners: ['sam-okafor', 'pawsome-studio'],
    connectedVia: 'private' as const,
  });
  const conn = (a: ReturnType<typeof access>): GitConnection => ({
    provider: 'github',
    host: 'github.com',
    state: 'connected',
    account: 'sam-okafor',
    checkedAt: NOW,
    access: a,
  });
  /** What the server answers: the POST (with or without a command id) and the status GET. */
  let post: unknown;
  let status: { body: unknown; code: number };
  beforeEach(() => {
    post = { ok: true, commandId: CMD };
    status = { body: { state: 'pending', reason: null }, code: 200 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        calls.push({ method, url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
        if (url === '/api/workstations')
          return json({
            workstations: [{ ...W, status: 'active', git: { connections: [], checkedAt: gitCheckedAt } }],
          });
        if (method === 'POST' && url.endsWith(`/workstations/${WS}/github-access`)) return json(post, 202);
        if (url.endsWith(`/workstations/${WS}/github-access/${CMD}`)) return json(status.body, status.code);
        return json({});
      }),
    );
  });
  afterEach(() => vi.useRealTimers());

  const qc = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (client: QueryClient, c: GitConnection) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <GitHubConnect w={W} c={c} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const finish = async () => {
    await userEvent.click(screen.getByTestId('github-limit-all'));
    await userEvent.click(screen.getByTestId('github-access-save'));
  };
  const statusReads = () => calls.filter((c) => c.url.endsWith(`/github-access/${CMD}`)).length;
  const posts = () =>
    calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/workstations/${WS}/github-access`));

  it('a refusal shows its reason in plain words at once, never the time-out, and Try again sends again', async () => {
    status.body = { state: 'refused', reason: 'unknown_owner' };
    render(tree(qc(), conn(access('created'))));
    await finish();
    const region = screen.getByTestId('github-access-status');
    await waitFor(() =>
      expect(region).toHaveTextContent(
        'Sam’s PC cannot create repositories in that account. Choose another one.',
      ),
    );
    expect(region).not.toHaveTextContent('has not answered');
    expect(region).not.toHaveTextContent('Saved on');
    expect(region).not.toHaveTextContent('unknown_owner');
    await userEvent.click(within(region).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts()).toHaveLength(2));
  });

  it('a taken change shows "Saved on" once the report carries it', async () => {
    const client = qc();
    const view = render(tree(client, conn(access('created'))));
    await finish();
    status.body = { state: 'done', reason: null };
    gitCheckedAt = '2026-12-16T10:01:00.000Z';
    view.rerender(tree(client, conn(access('all'))));
    const region = screen.getByTestId('github-access-status');
    await waitFor(() => expect(region).toHaveTextContent('Saved on Sam’s PC.'), { timeout: 5000 });
  });

  it('a computer that does not answer shows the time-out and Try again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(tree(qc(), conn(access('created'))));
    await finish();
    await waitFor(() => expect(statusReads()).toBeGreaterThan(0));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    const region = screen.getByTestId('github-access-status');
    await waitFor(() => expect(region).toHaveTextContent('Sam’s PC has not answered yet.'));
    expect(within(region).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('an older server without a command id reads no status and times out as before, without an error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    post = { ok: true };
    render(tree(qc(), conn(access('created'))));
    await finish();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    const region = screen.getByTestId('github-access-status');
    await waitFor(() => expect(region).toHaveTextContent('Sam’s PC has not answered yet.'));
    expect(statusReads()).toBe(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a status that is not found stops reading and the wait times out as before', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    status = { body: { error: 'not found' }, code: 404 };
    render(tree(qc(), conn(access('created'))));
    await finish();
    await waitFor(() => expect(statusReads()).toBe(1));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    const region = screen.getByTestId('github-access-status');
    await waitFor(() => expect(region).toHaveTextContent('Sam’s PC has not answered yet.'));
    expect(statusReads()).toBe(1);
  });
});
