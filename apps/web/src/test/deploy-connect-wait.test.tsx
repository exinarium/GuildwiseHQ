import type { DeployKeyDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddDedicatedKey } from '../components/delivery/connect/AddDedicatedKey.tsx';
import { ConnectServer } from '../components/delivery/connect/ConnectServer.tsx';
import { KeysList } from '../components/delivery/connect/KeysList.tsx';
import { PREPARE_ANSWER_TIMEOUT_MS, PrepareServer } from '../components/delivery/connect/PrepareServer.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { CHECK_ANSWER_TIMEOUT_MS } from '../lib/useAnswerWait.ts';

/** The four deploy-server screens wait for the computer with the one shared status region (GWP-831's WaitStatus). */

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const PROJECT = ID(1);
const WS = ID(20);
const WS2 = ID(21);
const TARGET = ID(32);
const FP = `SHA256:${'A'.repeat(43)}`;
const base = `/api/projects/${PROJECT}`;

const calls: Array<{ method: string; url: string; body?: any }> = [];
let routes: Record<string, (init: RequestInit) => Response> = {};
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  calls.length = 0;
  routes = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: init.method ?? 'GET',
        url,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return routes[`${init.method ?? 'GET'} ${String(url).split('?')[0]}`]?.(init) ?? json({});
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wrap = (el: React.ReactElement) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>{el}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
};
const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const posts = (path: string) => calls.filter((c) => c.method === 'POST' && c.url.endsWith(path));

/** An operation on the computer; `state` can change during a test (the next poll reads it). */
const op = (id: string) => {
  const o: { state: string; ok: boolean | null; errorText: string | null; result: unknown } = {
    state: 'pending',
    ok: null,
    errorText: null,
    result: null,
  };
  routes[`GET ${base}/delivery/ops/${id}`] = () =>
    json({ id, kind: 'x', at: '2026-10-20T10:00:00.000Z', ...o });
  return o;
};
const notOwnSpinner = (region: HTMLElement) => {
  // the only moving mark is the shared Checking indicator
  for (const el of document.querySelectorAll('.animate-spin'))
    expect(el.closest('[data-testid="checking-indicator"]') ?? region.contains(el)).toBeTruthy();
};

describe('PrepareServer waits with the shared status', () => {
  const report = {
    scope: 'ssh_target',
    at: '2026-10-20T10:00:00.000Z',
    docker: { installed: false, usable: false },
    containers: [],
    composeFiles: [],
    volumes: [],
    folders: [],
    backups: [],
    proxies: [],
    urls: [],
    listeners: [],
  };
  const screenOf = () =>
    wrap(
      <PrepareServer
        projectId={PROJECT}
        hosting="ssh"
        workstationId={WS}
        workstationName="Office PC"
        targetId={TARGET}
        report={report as never}
        suggestedName="Shop live"
        onPrepared={() => undefined}
      />,
    );

  it('the region is there before the press; a dry run that gets no answer says so and Try again runs it again', async () => {
    routes[`POST ${base}/delivery/prepare`] = () => json({ commandId: 'prep1', workstationId: WS }, 202);
    op('prep1');
    screenOf();
    const region = screen.getByTestId('prepare-working');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toHaveAttribute('data-phase', 'idle');
    await user().click(screen.getByTestId('prepare-dry'));
    expect(region).toHaveAttribute('data-phase', 'waiting');
    expect(region).toHaveTextContent('Trying it without changing anything…');
    expect(screen.getByTestId('prepare-dry')).toBeDisabled();
    notOwnSpinner(region);
    await later(CHECK_ANSWER_TIMEOUT_MS);
    await waitFor(() => expect(region).toHaveTextContent('Office PC has not answered yet.'));
    expect(region).not.toHaveTextContent('longer than usual');
    await user().click(within(region).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts('/delivery/prepare')).toHaveLength(2));
    expect(posts('/delivery/prepare')[1]?.body).toMatchObject({ dryRun: true });
  });

  it('an answer shows the result; a refusal shows the reason, never the time-out', async () => {
    routes[`POST ${base}/delivery/prepare`] = () => json({ commandId: 'prep2', workstationId: WS }, 202);
    const o = op('prep2');
    screenOf();
    await user().click(screen.getByTestId('prepare-dry'));
    Object.assign(o, { state: 'failed', ok: false, errorText: 'Docker could not be installed.' });
    await later(1500);
    expect(await screen.findByTestId('prepare-error')).toHaveTextContent('Docker could not be installed.');
    const region = screen.getByTestId('prepare-working');
    await waitFor(() => expect(region).toHaveAttribute('data-phase', 'idle'));
    await later(CHECK_ANSWER_TIMEOUT_MS);
    expect(region).not.toHaveTextContent('has not answered');
  });

  it('a real set-up waits longer and offers no Try again (a second run must not queue behind the first)', async () => {
    routes[`POST ${base}/delivery/prepare`] = () => json({ commandId: 'prep3', workstationId: WS }, 202);
    const o = op('prep3');
    screenOf();
    await user().click(screen.getByTestId('prepare-run'));
    const region = screen.getByTestId('prepare-working');
    expect(region).toHaveTextContent('Setting it up (installing can take a few minutes)…');
    await later(CHECK_ANSWER_TIMEOUT_MS);
    expect(region).toHaveAttribute('data-phase', 'waiting');
    await later(PREPARE_ANSWER_TIMEOUT_MS - CHECK_ANSWER_TIMEOUT_MS);
    await waitFor(() => expect(region).toHaveTextContent('Office PC has not answered yet.'));
    expect(within(region).queryByRole('button', { name: 'Try again' })).toBeNull();
    // a late answer still shows
    Object.assign(o, { state: 'done', ok: true, result: { ok: true, steps: [] } });
    await later(1500);
    expect(await screen.findByTestId('prepare-done')).toBeInTheDocument();
  });
});

describe('KeysList waits with the shared status', () => {
  const key = (over: Partial<DeployKeyDto> = {}): DeployKeyDto => ({
    targetId: TARGET,
    workstationId: WS,
    workstationName: 'Old laptop',
    fingerprint: FP as never,
    state: 'active',
    alias: 'aom-shop',
    address: 'shop.example.com',
    user: 'root',
    port: 22,
    hostKeyFingerprint: null,
    addedAt: '2026-10-01T10:00:00.000Z',
    revokedAt: null,
    ...over,
  });
  const screenOf = () =>
    wrap(
      <KeysList
        projectId={PROJECT}
        targetId={TARGET}
        signInWorkstationId={WS2}
        signInWorkstationName="New PC"
        keys={[key()]}
      />,
    );
  const remove = async () => {
    await user().click(screen.getByTestId('key-remove'));
    await user().click(await screen.findByRole('button', { name: 'Remove the key' }));
  };

  it('removing waits in the region; no answer says so and Try again removes the same key again', async () => {
    routes[`POST ${base}/delivery/targets/${TARGET}/revoke-key`] = () =>
      json({ commandId: 'rev1', workstationId: WS2 }, 202);
    op('rev1');
    screenOf();
    const region = screen.getByTestId('key-remove-status');
    expect(region).toHaveAttribute('data-phase', 'idle');
    await remove();
    expect(region).toHaveTextContent('Removing the key from the server…');
    notOwnSpinner(region);
    await later(CHECK_ANSWER_TIMEOUT_MS);
    await waitFor(() => expect(region).toHaveTextContent('New PC has not answered yet.'));
    await user().click(within(region).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts('/revoke-key')).toHaveLength(2));
    expect(posts('/revoke-key')[1]?.body).toMatchObject({ fingerprint: FP, workstationId: WS2 });
  });

  it('an answer shows the result, and a refusal its reason', async () => {
    routes[`POST ${base}/delivery/targets/${TARGET}/revoke-key`] = () =>
      json({ commandId: 'rev2', workstationId: WS2 }, 202);
    const o = op('rev2');
    screenOf();
    await remove();
    Object.assign(o, { state: 'done', ok: true });
    await later(1500);
    expect(await screen.findByTestId('key-remove-result')).toHaveTextContent('The key was removed');
    expect(screen.getByTestId('key-remove-status')).toHaveAttribute('data-phase', 'idle');
  });

  it('a refusal shows its reason, not the time-out', async () => {
    routes[`POST ${base}/delivery/targets/${TARGET}/revoke-key`] = () =>
      json({ commandId: 'rev3', workstationId: WS2 }, 202);
    const o = op('rev3');
    screenOf();
    await remove();
    Object.assign(o, { state: 'failed', ok: false, errorText: 'The server refused the sign-in.' });
    await later(1500);
    expect(await screen.findByTestId('key-remove-result')).toHaveTextContent(
      'The server refused the sign-in.',
    );
    await later(CHECK_ANSWER_TIMEOUT_MS);
    expect(screen.getByTestId('key-remove-status')).not.toHaveTextContent('has not answered');
  });
});

describe('AddDedicatedKey waits with the shared status', () => {
  const screenOf = () =>
    wrap(
      <AddDedicatedKey
        projectId={PROJECT}
        workstationId={WS}
        workstationName="Office PC"
        alias="shop"
        targetId={TARGET}
      />,
    );
  const add = async () => {
    await user().click(screen.getByTestId('dedicated-key-open'));
    const region = screen.getByTestId('dedicated-key-status');
    expect(region).toHaveAttribute('data-phase', 'idle');
    await user().click(screen.getByTestId('dedicated-key-add'));
    return region;
  };

  it('no answer says so and Try again asks again', async () => {
    routes[`POST ${base}/delivery/connect`] = () =>
      json({ commandId: 'add1', workstationId: WS, targetId: TARGET, alias: 'shop' }, 202);
    op('add1');
    screenOf();
    const region = await add();
    expect(region).toHaveTextContent('Adding the key…');
    expect(screen.getByTestId('dedicated-key-add')).toBeDisabled();
    notOwnSpinner(region);
    await later(CHECK_ANSWER_TIMEOUT_MS);
    await waitFor(() => expect(region).toHaveTextContent('Office PC has not answered yet.'));
    await user().click(within(region).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts('/delivery/connect')).toHaveLength(2));
  });

  it('an answer shows it is done; a refusal its reason', async () => {
    routes[`POST ${base}/delivery/connect`] = () =>
      json({ commandId: 'add2', workstationId: WS, targetId: TARGET, alias: 'shop' }, 202);
    const o = op('add2');
    const view = screenOf();
    await add();
    Object.assign(o, { state: 'failed', ok: false, errorText: 'The sign-in did not work.' });
    await later(1500);
    expect(await screen.findByTestId('dedicated-key-error')).toHaveTextContent('The sign-in did not work.');
    expect(screen.getByTestId('dedicated-key-status')).not.toHaveTextContent('has not answered');
    view.unmount();

    routes[`POST ${base}/delivery/connect`] = () =>
      json({ commandId: 'add3', workstationId: WS, targetId: TARGET, alias: 'shop' }, 202);
    const o3 = op('add3');
    screenOf();
    await add();
    Object.assign(o3, { state: 'done', ok: true });
    await later(1500);
    expect(await screen.findByTestId('dedicated-key-done')).toBeInTheDocument();
  });
});

describe('ConnectServer waits in one status region', () => {
  const setupState = {
    canEdit: true,
    canApprove: true,
    draft: null,
    current: {
      setup: null,
      handEdited: [],
      recipePresent: false,
      recipeStatus: null,
      observedHash: null,
      approvedHash: null,
      lint: [],
      dryRunOk: [],
      custom: false,
    },
    publish: null,
    targets: [],
    workstations: [
      {
        id: WS,
        name: 'Office PC',
        connected: true,
        mine: true,
        canProbe: true,
        blocked: null,
        canConnect: true,
      },
    ],
    probes: [],
    writeBlocked: null,
    scan: null,
    scanProblem: null,
    proposal: null,
    generator: 'setup-1.4',
  };
  const start = async () => {
    routes[`GET ${base}/delivery/setup`] = () => json(setupState);
    routes[`GET /api/workstations/${WS}/sudo-key`] = () => json({ keyId: 'k1', publicKey: 'cHVibGlj' });
    wrap(<ConnectServer projectId={PROJECT} onDone={() => undefined} onCancel={() => undefined} />);
    await user().type(await screen.findByTestId('connect-name'), 'Shop live');
    await user().type(screen.getByTestId('connect-address'), 'shop.example.com');
    const region = screen.getByTestId('connect-wait-status');
    expect(region).toHaveAttribute('data-phase', 'idle');
    await user().click(screen.getByTestId('connect-continue'));
    return region;
  };

  it('the fingerprint wait shows Checking in the region; no answer says so and Try again asks again', async () => {
    routes[`POST ${base}/delivery/hostkey`] = () => json({ commandId: 'scan1', workstationId: WS }, 202);
    op('scan1');
    const region = await start();
    // the same node, from before the click
    expect(screen.getByTestId('connect-wait-status')).toBe(region);
    expect(region).toHaveTextContent('Asking shop.example.com for its fingerprint from Office PC…');
    notOwnSpinner(region);
    await later(CHECK_ANSWER_TIMEOUT_MS);
    await waitFor(() => expect(region).toHaveTextContent('Office PC has not answered yet.'));
    expect(screen.queryByText(/Still waiting for/)).toBeNull();
    await user().click(within(region).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts('/delivery/hostkey')).toHaveLength(2));
  });

  it('an answer shows the fingerprint; a refusal its reason, not the time-out', async () => {
    routes[`POST ${base}/delivery/hostkey`] = () => json({ commandId: 'scan2', workstationId: WS }, 202);
    const o = op('scan2');
    const region = await start();
    Object.assign(o, { state: 'failed', ok: false, errorText: 'The server did not answer on port 22.' });
    await later(1500);
    expect(await screen.findByTestId('connect-scan-error')).toHaveTextContent('port 22');
    await waitFor(() => expect(region).toHaveAttribute('data-phase', 'idle'));
    await later(CHECK_ANSWER_TIMEOUT_MS);
    expect(region).not.toHaveTextContent('has not answered');
  });

  it('a found fingerprint ends the wait', async () => {
    routes[`POST ${base}/delivery/hostkey`] = () => json({ commandId: 'scan3', workstationId: WS }, 202);
    const o = op('scan3');
    const region = await start();
    Object.assign(o, {
      state: 'done',
      ok: true,
      result: { ok: true, keys: [{ type: 'ssh-ed25519', fingerprint: FP, bits: 256 }] },
    });
    await later(1500);
    expect(await screen.findByTestId('connect-fp')).toHaveTextContent(FP);
    expect(region).toHaveAttribute('data-phase', 'idle');
  });
});
