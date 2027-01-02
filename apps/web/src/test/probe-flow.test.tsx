import { NO_ANSWER_AFTER_MS, type ProbeReport, type SetupStateDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComputerWaitNotice } from '../components/ComputerWaitNotice.tsx';
import { AddServerDialog } from '../components/environments/AddPlaceDialogs.tsx';
import { emptyAnswers } from '../components/environments/answers.ts';
import { NativeDetails } from '../components/environments/EnvDetails.tsx';
import { EnvironmentDialog } from '../components/environments/EnvironmentDialog.tsx';
import { ProbeWaitNotice, probeNoticeShown } from '../components/environments/ProbeWaitNotice.tsx';
import { useProbeFlow } from '../components/environments/useProbeFlow.ts';
import { ToastProvider } from '../components/ui.tsx';
import { CHECK_ANSWER_TIMEOUT_MS } from '../lib/useAnswerWait.ts';

// A look at a computer (place choice, Check again, Add a server) ends in one of three ways: an answer, "not connected" or
// "no answer" after the shared limit. A late answer replaces the notice; Try again asks again with a new limit.
const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const PROJECT = ID(1);
const WS = ID(2);
const TARGET = ID(3);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const at = '2026-12-28T10:00:00.000Z';

const workstation = (over: Record<string, unknown> = {}) => ({
  id: WS,
  name: 'Office PC',
  connected: true,
  mine: true,
  canProbe: true,
  blocked: null,
  canConnect: true,
  ...over,
});
const report = (over: Record<string, unknown> = {}) =>
  ({
    scope: 'local',
    at,
    docker: { installed: true, usable: true, version: '29.1', composeVersion: '2.40.0' },
    containers: [],
    composeFiles: [],
    volumes: [],
    folders: [],
    backups: [],
    proxies: [],
    urls: [],
    listeners: [],
    ...over,
  }) as unknown as ProbeReport;
let probeN = 100;
const probe = (over: Record<string, unknown>) => ({
  id: ID(++probeN),
  targetId: null,
  workstationId: WS,
  workstationName: 'Office PC',
  scope: 'local',
  host: null,
  at,
  report: null,
  error: null,
  errorText: null,
  ...over,
});
const stack = {
  path: '/home/u/shop/docker-compose.yml',
  project: 'shop',
  services: [{ name: 'app', image: 'shop', ports: ['8080:80'], volumes: [], envFiles: [], vars: [] }],
  volumes: [],
};

/** What the server says; tests change it between polls. */
const world = {
  ws: workstation() as Record<string, unknown>,
  probes: [] as Array<ReturnType<typeof probe>>,
  /** The probe POST: accepted (202), refused because the computer is offline, refused for another reason, or never answered. */
  post: 'accept' as 'accept' | 'offline' | 'outdated' | 'hang',
};
const state = (): SetupStateDto =>
  ({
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
    workstations: [world.ws],
    probes: world.probes,
    writeBlocked: null,
    scan: null,
    scanProblem: null,
    proposal: null,
    generator: 'setup-1.4',
  }) as unknown as SetupStateDto;

const posts: Array<{ url: string; body: any }> = [];
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  posts.length = 0;
  world.ws = workstation();
  world.probes = [];
  world.post = 'accept';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const u = String(url);
      const method = init.method ?? 'GET';
      if (method === 'POST' && u.endsWith('/delivery/probe')) {
        posts.push({ url: u, body: JSON.parse(String(init.body)) });
        if (world.post === 'hang') return new Promise<Response>(() => {});
        if (world.post === 'offline')
          return json({ error: { code: 'workstation_offline', message: 'Office PC is offline.' } }, 409);
        if (world.post === 'outdated')
          return json({ error: { code: 'runner_outdated', message: 'Office PC needs an update.' } }, 409);
        return json({ commandId: ID(90), workstationId: WS }, 202);
      }
      if (method === 'POST' && u.endsWith('/deploy-targets'))
        return json({ id: TARGET, name: 'prod', kind: 'remote_ssh', workstationId: WS, host: 'prod' }, 201);
      if (u.endsWith('/delivery/setup')) return json(state());
      if (u.endsWith('/workstations')) return json([]);
      if (u.endsWith('/ci-checks')) return json({ repos: [] });
      return json({});
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
const Providers = ({ children, qc }: { children: ReactNode; qc: QueryClient }) => (
  <QueryClientProvider client={qc}>
    <MemoryRouter>
      <ToastProvider>{children}</ToastProvider>
    </MemoryRouter>
  </QueryClientProvider>
);
// real time also moves the fake clock a little (shouldAdvanceTime): checks just before the limit keep this margin
const MARGIN = 2_000;
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('useProbeFlow: how a look ends', () => {
  const hook = () => {
    const qc = client();
    return renderHook(
      ({ probes, ws }: { probes: Array<ReturnType<typeof probe>>; ws: Record<string, unknown> }) =>
        useProbeFlow(PROJECT, probes as never, [ws] as never),
      {
        initialProps: { probes: [] as Array<ReturnType<typeof probe>>, ws: workstation() },
        wrapper: ({ children }) => <Providers qc={qc}>{children}</Providers>,
      },
    );
  };
  const LOCAL = { scope: 'local' as const, workstationId: WS };

  it('the limit is the shared one', () => {
    expect(CHECK_ANSWER_TIMEOUT_MS).toBe(NO_ANSWER_AFTER_MS);
  });

  it('an answer in time: waiting, then answered with the result, never a notice', async () => {
    const h = hook();
    expect(h.result.current.phase).toBe('idle');
    act(() => h.result.current.ask(LOCAL));
    expect(h.result.current.phase).toBe('waiting');
    expect(h.result.current.loading).toBe(true);
    await waitFor(() => expect(posts).toHaveLength(1));
    await advance(5_000);
    expect(h.result.current.phase).toBe('waiting');
    const row = probe({ report: report() });
    h.rerender({ probes: [row], ws: workstation() });
    expect(h.result.current.phase).toBe('answered');
    expect(h.result.current.loading).toBe(false);
    expect(h.result.current.result?.id).toBe(row.id);
    await advance(CHECK_ANSWER_TIMEOUT_MS);
    expect(h.result.current.phase).toBe('answered');
  });

  it('a refusal because the computer is offline is "not connected" at once, without a second error', async () => {
    world.post = 'offline';
    const h = hook();
    act(() => h.result.current.ask(LOCAL));
    await waitFor(() => expect(h.result.current.phase).toBe('not_connected'));
    expect(h.result.current.loading).toBe(false);
    expect(h.result.current.error).toBeNull();
    expect(h.result.current.computerName).toBe('Office PC');
  });

  it('any other refusal ends the wait as before, with the server text', async () => {
    world.post = 'outdated';
    const h = hook();
    act(() => h.result.current.ask(LOCAL));
    await waitFor(() => expect(h.result.current.phase).toBe('idle'));
    expect(h.result.current.loading).toBe(false);
    expect((h.result.current.error as Error).message).toBe('Office PC needs an update.');
  });

  it('the computer drops while the look waits: "not connected"', async () => {
    const h = hook();
    act(() => h.result.current.ask(LOCAL));
    await waitFor(() => expect(posts).toHaveLength(1));
    h.rerender({ probes: [], ws: workstation({ connected: false }) });
    expect(h.result.current.phase).toBe('not_connected');
  });

  it('no answer: waiting until just before the limit, "no answer" at the limit', async () => {
    const h = hook();
    act(() => h.result.current.ask(LOCAL));
    await advance(CHECK_ANSWER_TIMEOUT_MS - MARGIN);
    expect(h.result.current.phase).toBe('waiting');
    await advance(MARGIN);
    expect(h.result.current.phase).toBe('no_answer');
    expect(h.result.current.loading).toBe(false);
  });

  it('a late answer replaces "no answer" and "not connected"', async () => {
    const h = hook();
    act(() => h.result.current.ask(LOCAL));
    await advance(CHECK_ANSWER_TIMEOUT_MS);
    expect(h.result.current.phase).toBe('no_answer');
    const late = probe({ report: report() });
    h.rerender({ probes: [late], ws: workstation() });
    expect(h.result.current.phase).toBe('answered');
    expect(h.result.current.result?.id).toBe(late.id);

    act(() => h.result.current.ask(LOCAL));
    h.rerender({ probes: [late], ws: workstation({ connected: false }) });
    expect(h.result.current.phase).toBe('not_connected');
    const back = probe({ report: report() });
    h.rerender({ probes: [back], ws: workstation() });
    expect(h.result.current.phase).toBe('answered');
    expect(h.result.current.result?.id).toBe(back.id);
  });

  it('Try again sends the same look again and counts a new limit from then', async () => {
    const h = hook();
    const req = { scope: 'local' as const, workstationId: WS, hints: { dirs: ['/srv/shop'] } };
    act(() => h.result.current.ask(req));
    await advance(CHECK_ANSWER_TIMEOUT_MS);
    expect(h.result.current.phase).toBe('no_answer');
    act(() => h.result.current.retry());
    expect(h.result.current.phase).toBe('waiting');
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]?.body).toEqual(posts[0]?.body);
    expect(posts[1]?.body.hints).toEqual({ dirs: ['/srv/shop'] });
    await advance(CHECK_ANSWER_TIMEOUT_MS - MARGIN);
    expect(h.result.current.phase).toBe('waiting');
    await advance(MARGIN);
    expect(h.result.current.phase).toBe('no_answer');
  });

  it('a new look while waiting starts a new limit; a refusal of the earlier look does not end the newer one', async () => {
    let refuseFirst: (r: Response) => void = () => {};
    world.post = 'hang';
    const h = hook();
    // the first look's POST stays open, and is refused later
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce(
      (url: string, init: RequestInit = {}) => {
        posts.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return new Promise<Response>((r) => {
          refuseFirst = r;
        });
      },
    );
    act(() => h.result.current.ask(LOCAL));
    await advance(CHECK_ANSWER_TIMEOUT_MS / 2);
    world.post = 'accept';
    act(() => h.result.current.ask({ ...LOCAL, hints: { dirs: ['/opt'] } }));
    await waitFor(() => expect(posts).toHaveLength(2));
    await act(async () => {
      refuseFirst(json({ error: { code: 'workstation_offline', message: 'Office PC is offline.' } }, 409));
    });
    await advance(CHECK_ANSWER_TIMEOUT_MS / 2 + 1);
    expect(h.result.current.phase).toBe('waiting');
    await advance(CHECK_ANSWER_TIMEOUT_MS / 2);
    expect(h.result.current.phase).toBe('no_answer');
  });
});

describe('the look notice wording', () => {
  it('asks to try again, and says nothing about a save', () => {
    const qc = client();
    render(
      <Providers qc={qc}>
        <ComputerWaitNotice
          wait={{ state: 'not_connected', since: at, computer: null }}
          doing="look"
          onSaveAgain={() => {}}
          saveAgainLabel="Try again"
          testId="look"
        />
        <ComputerWaitNotice
          wait={{ state: 'no_answer', since: at, computer: null }}
          doing="look"
          onSaveAgain={() => {}}
          saveAgainLabel="Try again"
          testId="look2"
        />
      </Providers>,
    );
    expect(screen.getByTestId('look')).toHaveTextContent(
      'The computer is not connected. Connect it, then try again.',
    );
    expect(screen.getByTestId('look2')).toHaveTextContent(
      'The computer has not answered for a minute. Check that it is on and connected, then try again.',
    );
    for (const id of ['look', 'look2']) {
      expect(screen.getByTestId(id).textContent).not.toMatch(/written|save/i);
      expect(screen.getByTestId(`${id}-save-again`)).toHaveTextContent('Try again');
    }
  });
});

describe('Add a server', () => {
  const open = () => {
    const qc = client();
    return render(
      <Providers qc={qc}>
        <AddServerDialog projectId={PROJECT} state={state()} onClose={() => {}} onAdded={() => {}} />
      </Providers>,
    );
  };

  it('the only own computer is not connected: says so at once, with Try again', async () => {
    world.ws = workstation({ connected: false, canProbe: false });
    world.post = 'offline';
    open();
    const n = await screen.findByTestId('probe-wait');
    expect(n).toHaveAttribute('data-state', 'not_connected');
    expect(n).toHaveTextContent('Office PC is not connected. Connect it, then try again.');
    expect(screen.queryByTestId('probe-waiting')).toBeNull();
    expect(screen.queryByText('Office PC is offline.')).toBeNull();
    fireEvent.click(screen.getByTestId('probe-wait-save-again'));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]?.body).toEqual({ scope: 'ssh_hosts', workstationId: WS });
  });

  it('a silent computer: the spinner, then "no answer" after the limit; a late answer shows the servers', async () => {
    open();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(await screen.findByTestId('probe-waiting')).toHaveTextContent(
      'Looking at the servers Office PC can sign in to',
    );
    await advance(CHECK_ANSWER_TIMEOUT_MS - MARGIN);
    expect(screen.getByTestId('probe-waiting')).toBeInTheDocument();
    expect(screen.queryByTestId('probe-wait')).toBeNull();
    await advance(MARGIN);
    const n = await screen.findByTestId('probe-wait');
    expect(n).toHaveAttribute('data-state', 'no_answer');
    expect(n).toHaveTextContent('Office PC has not answered for a minute');
    expect(screen.queryByTestId('probe-waiting')).toBeNull();

    world.probes = [
      probe({
        scope: 'ssh_hosts',
        report: report({
          scope: 'ssh_hosts',
          sshHosts: [{ alias: 'prod', hostname: 'prod.example.com', user: 'deploy', state: 'reachable' }],
        }),
      }),
    ];
    await advance(3_500);
    expect(await screen.findByTestId('host-prod')).toBeInTheDocument();
    expect(screen.queryByTestId('probe-wait')).toBeNull();
  });

  it('Try again after no answer: the spinner again and a new look', async () => {
    open();
    await screen.findByTestId('probe-waiting');
    await advance(CHECK_ANSWER_TIMEOUT_MS);
    fireEvent.click(await screen.findByTestId('probe-wait-save-again'));
    expect(await screen.findByTestId('probe-waiting')).toBeInTheDocument();
    expect(screen.queryByTestId('probe-wait')).toBeNull();
    await waitFor(() => expect(posts).toHaveLength(2));
  });

  it('looking at a chosen server ends too: no endless spinner, a notice after the limit', async () => {
    world.probes = [
      probe({
        scope: 'ssh_hosts',
        report: report({
          scope: 'ssh_hosts',
          sshHosts: [{ alias: 'prod', hostname: 'prod.example.com', user: 'deploy', state: 'reachable' }],
        }),
      }),
    ];
    open();
    // the hosts row was already there before the dialog asked: wait until the look ends with an answer
    world.probes = [{ ...world.probes[0]!, id: ID(500) }];
    await advance(3_500);
    fireEvent.click(await screen.findByTestId('host-use-prod'));
    const look = await screen.findByTestId('server-look');
    await waitFor(() => expect(posts.some((p) => p.body.scope === 'ssh_target')).toBe(true));
    expect(within(look).getByText(/Looking at prod/)).toBeInTheDocument();
    await advance(CHECK_ANSWER_TIMEOUT_MS);
    const n = await screen.findByTestId('server-look-wait');
    expect(n).toHaveAttribute('data-state', 'no_answer');
    expect(within(look).queryByText(/Looking at prod/)).toBeNull();
    // the late answer is shown in place of the notice
    world.probes = [
      ...world.probes,
      probe({
        scope: 'ssh_target',
        host: 'prod',
        report: report({ scope: 'ssh_target', composeFiles: [stack] }),
      }),
    ];
    await advance(3_500);
    expect(await screen.findByTestId('server-found')).toBeInTheDocument();
    expect(screen.queryByTestId('server-look-wait')).toBeNull();
  });
});

describe('Check this address', () => {
  // wired as in the environment dialog: the look's notice goes under the address field
  function Details() {
    const flow = useProbeFlow(PROJECT, world.probes as never, [world.ws] as never);
    const answers = {
      ...emptyAnswers('test'),
      runtime: 'native' as const,
      healthUrl: 'http://localhost:8080/ready',
    };
    return (
      <NativeDetails
        answers={answers}
        set={() => {}}
        setNative={() => {}}
        changes={[]}
        urls={[]}
        onCheckUrl={(url) => flow.ask({ scope: 'local', workstationId: WS, hints: { urls: [url] } })}
        checking={flow.loading}
        checkNotice={probeNoticeShown(flow) ? <ProbeWaitNotice flow={flow} testId="check-wait" /> : null}
      />
    );
  }

  it('a silent computer: the button stops loading after the limit and the notice says why', async () => {
    const qc = client();
    render(
      <Providers qc={qc}>
        <Details />
      </Providers>,
    );
    const button = screen.getByRole('button', { name: 'Check this address' });
    fireEvent.click(button);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body.hints).toEqual({ urls: ['http://localhost:8080/ready'] });
    expect(screen.queryByTestId('check-wait')).toBeNull();
    expect(screen.getByRole('button', { name: 'Check this address' })).toHaveAttribute('aria-busy', 'true');
    await advance(CHECK_ANSWER_TIMEOUT_MS);
    const n = await screen.findByTestId('check-wait');
    expect(n).toHaveAttribute('data-state', 'no_answer');
    expect(screen.getByRole('button', { name: 'Check this address' })).not.toHaveAttribute(
      'aria-busy',
      'true',
    );
    fireEvent.click(screen.getByTestId('check-wait-save-again'));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(screen.queryByTestId('check-wait')).toBeNull();
  });
});

describe('the place choice and Check again', () => {
  const open = () => {
    const qc = client();
    return render(
      <Providers qc={qc}>
        <EnvironmentDialog
          projectId={PROJECT}
          state={state()}
          initialPlaceId={`ws:${WS}`}
          onClose={() => {}}
          onAdvanced={() => {}}
        />
      </Providers>,
    );
  };

  it('a silent computer: "no answer" after the limit, Try again looks again, and the answer shows the apps', async () => {
    open();
    expect(await screen.findByTestId('probe-waiting')).toBeInTheDocument();
    await advance(CHECK_ANSWER_TIMEOUT_MS);
    const n = await screen.findByTestId('probe-wait');
    expect(n).toHaveAttribute('data-state', 'no_answer');
    expect(n).toHaveTextContent(
      'Office PC has not answered for a minute. Check that it is on and connected, then try again.',
    );
    expect(screen.queryByTestId('probe-waiting')).toBeNull();

    fireEvent.click(screen.getByTestId('probe-wait-save-again'));
    expect(await screen.findByTestId('probe-waiting')).toBeInTheDocument();
    await waitFor(() => expect(posts).toHaveLength(2));
    world.probes = [probe({ report: report({ composeFiles: [stack] }) })];
    await advance(3_500);
    expect(await screen.findByTestId('found-intro')).toHaveTextContent('Found on Office PC');
    expect(screen.queryByTestId('probe-wait')).toBeNull();
  });

  it('the computer is not connected: says so at once, and a late answer replaces it', async () => {
    world.post = 'offline';
    open();
    const n = await screen.findByTestId('probe-wait');
    expect(n).toHaveAttribute('data-state', 'not_connected');
    expect(n).toHaveTextContent('Office PC is not connected. Connect it, then try again.');
    expect(screen.queryByTestId('probe-waiting')).toBeNull();
    expect(screen.queryByText('Office PC is offline.')).toBeNull();

    // Check again from the list is the same look; here the computer is back and answers
    world.post = 'accept';
    fireEvent.click(screen.getByTestId('probe-wait-save-again'));
    await waitFor(() => expect(posts).toHaveLength(2));
    world.probes = [probe({ report: report({ composeFiles: [stack] }) })];
    await advance(3_500);
    expect(await screen.findByTestId('found-intro')).toBeInTheDocument();
    expect(screen.queryByTestId('probe-wait')).toBeNull();
  });

  it('a computer that answers in time shows the apps as before, with no notice', async () => {
    open();
    await waitFor(() => expect(posts).toHaveLength(1));
    world.probes = [probe({ report: report({ composeFiles: [stack] }) })];
    await advance(3_500);
    expect(await screen.findByTestId('found-intro')).toBeInTheDocument();
    await advance(CHECK_ANSWER_TIMEOUT_MS);
    expect(screen.queryByTestId('probe-wait')).toBeNull();
    expect(screen.queryByTestId('probe-waiting')).toBeNull();
  });
});
