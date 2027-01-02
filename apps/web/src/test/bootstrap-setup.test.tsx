import { BOOTSTRAP_STEPS, BOOTSTRAP_WORDS, type BootstrapJobDto, type BootstrapStepDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapPollMs } from '../api/queries/bootstrap.ts';
import { BootstrapProgressCardView } from '../components/bootstrap/BootstrapProgressCard.tsx';
import { BootstrapStepList, stepChanges, stepLook } from '../components/bootstrap/BootstrapStepList.tsx';
import { SettingUp, SettingUpView, SetupReady } from '../pages/new-project/SettingUp.tsx';

const ID = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
const step = (key: BootstrapStepDto['key'], over: Partial<BootstrapStepDto> = {}): BootstrapStepDto => ({
  key,
  position: BOOTSTRAP_STEPS.indexOf(key) + 1,
  state: 'waiting',
  attempt: 1,
  title: `title ${key}`,
  subtitle: `sub ${key}`,
  mono: key === 'starter',
  notApplicable: false,
  canRetry: false,
  canSkip: false,
  updatedAt: new Date(0).toISOString(),
  ...over,
});
const job = (
  over: Partial<BootstrapJobDto> = {},
  overrides: Record<string, Partial<BootstrapStepDto>> = {},
): BootstrapJobDto => ({
  id: ID,
  orgId: ID,
  projectId: ID,
  projectKey: 'SALON',
  projectName: 'Salon',
  state: 'running',
  startedAt: new Date(0).toISOString(),
  doneCount: 2,
  computer: 'Studio',
  steps: BOOTSTRAP_STEPS.map((k) => step(k, overrides[k])),
  ...over,
});
const fetchMock = vi.fn();
const json = (b: unknown) =>
  new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
const mount = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async () => json(job()));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Setting up', () => {
  it('shows the eight lines with their states and the screen words', () => {
    mount(
      <SettingUpView
        job={job(
          {},
          {
            project: { state: 'done' },
            repository: { state: 'done' },
            tools: { state: 'running' },
            starter: { notApplicable: true, state: 'skipped', note: 'Not needed for this project.' },
            testcopy: {
              state: 'skipped',
              note: 'Skipped. You can start a test copy from the project later.',
            },
          },
        )}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Setting up Salon' })).toBeInTheDocument();
    expect(screen.getByText(/Each line is something you used to do by hand/)).toBeInTheDocument();
    for (const k of BOOTSTRAP_STEPS) expect(screen.getByTestId(`bootstrap-step-${k}`)).toBeInTheDocument();
    expect(screen.getByTestId('bootstrap-step-tools')).toHaveAttribute('data-state', 'running');
    expect(screen.getByTestId('bootstrap-step-starter')).toHaveAttribute('data-state', 'not-applicable');
    expect(screen.getByText('Not needed for this project.')).toBeInTheDocument();
    expect(screen.getByText('sub starter')).toHaveClass('font-mono');
  });

  it('a failed step shows the drawn error; Try again and Skip call the right endpoints', async () => {
    mount(
      <SettingUpView
        job={job(
          { state: 'failed', devopsName: 'Forge' },
          {
            tools: {
              state: 'failed',
              canRetry: true,
              canSkip: true,
              canAskDevops: true,
              skipLabel: 'Skip, install it later',
              error: {
                code: 'download_failed',
                title: 'The browser for tests did not download.',
                body: 'The connection dropped at 61%. Nothing is broken; the other tools are installed.',
              },
            },
          },
        )}
      />,
    );
    expect(screen.getByText('The browser for tests did not download.')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('bootstrap-retry-tools'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/bootstrap-jobs/${ID}/steps/tools/retry`,
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    await userEvent.click(screen.getByTestId('bootstrap-skip-tools'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/bootstrap-jobs/${ID}/steps/tools/skip`,
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(screen.getByText('Skip, install it later')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Ask Forge to look'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/bootstrap-jobs/${ID}/steps/tools/ask-devops`,
        expect.objectContaining({ method: 'POST' }),
      ),
    );
  });

  it('a failed step that cannot be skipped has no Skip button', () => {
    mount(
      <SettingUpView
        job={job(
          { state: 'failed' },
          {
            commit: {
              state: 'failed',
              canRetry: true,
              error: { code: 'push_refused', title: 'x', body: 'y' },
            },
          },
        )}
      />,
    );
    expect(screen.getByTestId('bootstrap-retry-commit')).toBeInTheDocument();
    expect(screen.queryByTestId('bootstrap-skip-commit')).toBeNull();
  });

  it('a step waiting on the Desk says so, with a link', () => {
    mount(
      <SettingUpView job={job({}, { tools: { state: 'running', needsYou: { kind: 'desk', count: 2 } } })} />,
    );
    expect(screen.getByText(/Waiting for your answer on the Desk \(2\)/)).toBeInTheDocument();
    expect(screen.getByText('Open Desk')).toBeInTheDocument();
  });

  const ITEM = '0b7a9a1e-5d3c-4c8e-9a61-3f1b2c4d5e6f';
  for (const width of [375, 1280])
    it(`the test copy waiting for a tool names it and opens that exact Desk item (${width} px)`, async () => {
      window.innerWidth = width;
      window.dispatchEvent(new Event('resize'));
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter initialEntries={['/setup']}>
            <Routes>
              <Route
                path="/setup"
                element={
                  <SettingUpView
                    job={job(
                      {},
                      {
                        testcopy: {
                          state: 'running',
                          needsYou: {
                            kind: 'desk',
                            count: 1,
                            deskItemId: ITEM,
                            text: BOOTSTRAP_WORDS.waitingForYes('Node.js', '22.23.5', 'Studio'),
                          },
                        },
                      },
                    )}
                  />
                }
              />
              <Route path="/desk/:id" element={<p>desk item page</p>} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      const waiting = screen.getByTestId('bootstrap-waiting-testcopy');
      expect(waiting).toHaveTextContent('Waiting for your yes: install Node.js 22.23.5 on Studio');
      expect(waiting.className).toContain('flex-wrap');
      const button = screen.getByTestId('bootstrap-desk-item-testcopy');
      expect(button).toHaveAttribute('href', `/desk/${ITEM}`);
      expect(button).toHaveTextContent('Answer on the Desk');
      expect(screen.queryByText('Open Desk')).toBeNull();
      await userEvent.click(button);
      expect(await screen.findByText('desk item page')).toBeInTheDocument();
    });

  it('a failed test copy shows the failing step and its last lines, and the Desk item when that is the reason', () => {
    mount(
      <SettingUpView
        job={job(
          {},
          {
            testcopy: {
              state: 'failed',
              canRetry: true,
              error: {
                code: 'start_failed',
                title: 'The test copy did not start.',
                body: 'Atlas can look at why; the team can work without it.',
                output: {
                  reason: 'step "install" failed (exit 127)',
                  lines: ['npm install', 'sh: npm: command not found'],
                },
                deskItemId: ITEM,
              },
            },
          },
        )}
      />,
    );
    const callout = screen.getByTestId('bootstrap-error');
    expect(callout).toHaveTextContent('step "install" failed (exit 127)');
    expect(screen.getByTestId('bootstrap-error-output').textContent).toBe(
      'npm install\nsh: npm: command not found',
    );
    expect(screen.getByTestId('bootstrap-error-desk-item-testcopy')).toHaveAttribute('href', `/desk/${ITEM}`);
  });

  it('a failed step without output shows only the title and body', () => {
    mount(
      <SettingUpView
        job={job(
          {},
          {
            testcopy: {
              state: 'failed',
              error: { code: 'start_failed', title: 'The test copy did not start.', body: 'b' },
            },
          },
        )}
      />,
    );
    expect(screen.queryByTestId('bootstrap-error-output')).toBeNull();
    expect(screen.queryByTestId('bootstrap-error-desk-item-testcopy')).toBeNull();
  });

  it('the ready page says the project is running', () => {
    mount(
      <SetupReady
        job={job({
          state: 'done',
          doneCount: 8,
          ready: {
            boardPath: '/p/SALON/board',
            crewNames: ['Ada'],
            builtWith: 'Next.js',
            code: 'acme/salon',
            toolsInstalled: 2,
          },
        })}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Salon is running' })).toBeInTheDocument();
    expect(screen.getByText('Open the project').closest('a')).toHaveAttribute('href', '/p/SALON/board');
  });
});

describe('Home progress card', () => {
  it('shows the count while the job is open and the failed step when one needs the user', () => {
    const { unmount } = mount(<BootstrapProgressCardView job={job()} />);
    expect(screen.getByTestId('bootstrap-progress-count')).toHaveTextContent('2 of 8 steps done');
    expect(screen.getByText('Continue').closest('a')).toHaveAttribute('href', `/new/${ID}`);
    unmount();
    mount(<BootstrapProgressCardView job={job({ state: 'failed' }, { tools: { state: 'failed' } })} />);
    expect(screen.getByTestId('bootstrap-progress-count')).toHaveTextContent('title tools needs you');
  });
  it('shows nothing once the job is done', () => {
    mount(<BootstrapProgressCardView job={job({ state: 'done' })} />);
    expect(screen.queryByTestId('bootstrap-progress-card')).toBeNull();
  });
});

const toolsFailed = {
  state: 'failed',
  canRetry: true,
  canSkip: true,
  canAskDevops: true,
  skipLabel: BOOTSTRAP_WORDS.skipTools,
  error: {
    code: 'download_failed',
    title: 'The browser for tests did not download.',
    body: 'The connection dropped at 61%. Nothing is broken; the other tools are installed.',
  },
} satisfies Partial<BootstrapStepDto>;
const mixed = () =>
  job(
    { state: 'failed', doneCount: 2 },
    {
      project: { state: 'done' },
      repository: { state: 'skipped', note: 'skipped note' },
      tools: toolsFailed,
      starter: { state: 'running' },
    },
  );
const look = (k: string) => screen.getByTestId(`bootstrap-step-${k}`).getAttribute('data-look');
const routed = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/new/${ID}`]}>
        <Routes>
          <Route path="/new/:jobId" element={<SettingUp />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

describe('Setting up: the five drawn looks', () => {
  it('stepLook maps every server state to a drawn look', () => {
    expect(stepLook(undefined)).toBe('empty');
    expect(stepLook(step('project', { state: 'waiting' }))).toBe('waiting');
    expect(stepLook(step('project', { state: 'running' }))).toBe('running');
    expect(stepLook(step('project', { state: 'failed' }))).toBe('failed');
    expect(stepLook(step('project', { state: 'done' }))).toBe('done');
    expect(stepLook(step('project', { state: 'skipped' }))).toBe('done');
  });

  it('without a job every line is drawn empty, with no step words', () => {
    mount(<SettingUpView />);
    const list = screen.getByTestId('bootstrap-steps');
    expect(list).toHaveAttribute('aria-busy', 'true');
    expect(within(list).getAllByRole('listitem')).toHaveLength(8);
    for (const k of BOOTSTRAP_STEPS) {
      expect(screen.getByTestId(`bootstrap-step-${k}`)).toHaveAttribute('data-state', 'empty');
      expect(look(k)).toBe('empty');
    }
    for (const w of Object.values(BOOTSTRAP_WORDS.stepState)) expect(screen.queryByText(w)).toBeNull();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    expect(screen.getByText('Loading...')).toBeInTheDocument();
  });

  it('draws done, running, waiting and failed lines as on the boards, in job order', () => {
    // the server order is shuffled: the page still draws the job order
    const j = mixed();
    mount(<SettingUpView job={{ ...j, steps: [...j.steps].reverse() }} />);
    const ids = within(screen.getByTestId('bootstrap-steps'))
      .getAllByRole('listitem')
      .map((li) => li.getAttribute('data-testid'));
    expect(ids).toEqual(BOOTSTRAP_STEPS.map((k) => `bootstrap-step-${k}`));
    expect(look('project')).toBe('done');
    expect(look('repository')).toBe('done');
    expect(screen.getByTestId('bootstrap-step-repository')).toHaveAttribute('data-state', 'skipped');
    expect(look('tools')).toBe('failed');
    expect(look('starter')).toBe('running');
    expect(look('commit')).toBe('waiting');

    const marker = (k: string) =>
      within(screen.getByTestId(`bootstrap-step-${k}`)).getByTestId('bootstrap-marker');
    expect(marker('project')).toHaveClass('bg-success-soft');
    expect(marker('repository')).toHaveClass('bg-sunken');
    expect(marker('tools')).toHaveClass('bg-danger-soft');
    expect(marker('starter')).toHaveClass('animate-spin', 'border-t-brand', 'motion-reduce:animate-none');
    expect(marker('commit')).toHaveClass('border-line');
    expect(screen.getByText('title commit')).toHaveClass('text-muted');
    expect(screen.getByText('title starter')).toHaveClass('font-medium');
    expect(screen.getByText('sub starter')).toHaveClass('font-mono');

    // the state is said in words as well as drawn
    const word = (k: string, w: string) =>
      expect(within(screen.getByTestId(`bootstrap-step-${k}`)).getByText(w)).toHaveClass('sr-only');
    word('project', BOOTSTRAP_WORDS.stepState.done);
    word('repository', BOOTSTRAP_WORDS.stepState.skipped);
    word('tools', BOOTSTRAP_WORDS.stepState.failed);
    word('starter', BOOTSTRAP_WORDS.stepState.running);
    word('commit', BOOTSTRAP_WORDS.stepState.waiting);
  });

  it('uses the spec words, puts Save and close first, and the failed buttons below the callout', () => {
    mount(<SettingUpView job={mixed()} />);
    const save = screen.getByTestId('setup-save-close');
    const h1 = screen.getByRole('heading', { name: BOOTSTRAP_WORDS.pageTitle('Salon') });
    expect(save).toHaveTextContent(BOOTSTRAP_WORDS.saveAndClose);
    expect(save.compareDocumentPosition(h1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(BOOTSTRAP_WORDS.lead)).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: BOOTSTRAP_WORDS.pageTitle('Salon') })).toHaveAttribute(
      'aria-valuetext',
      BOOTSTRAP_WORDS.homeProgress(2),
    );
    const err = screen.getByTestId('bootstrap-error');
    expect(err).toHaveTextContent(toolsFailed.error.title);
    expect(err).toHaveTextContent(toolsFailed.error.body);
    const retry = screen.getByRole('button', { name: BOOTSTRAP_WORDS.tryAgain });
    expect(err.contains(retry)).toBe(false);
    expect(screen.getByTestId('bootstrap-step-tools').contains(retry)).toBe(true);
    expect(screen.getByRole('button', { name: BOOTSTRAP_WORDS.skipTools })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: BOOTSTRAP_WORDS.askDevops('the DevOps engineer') }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed step the server cannot retry shows no Try again', () => {
    mount(<SettingUpView job={job({ state: 'failed' }, { tools: { ...toolsFailed, canRetry: false } })} />);
    expect(screen.getByTestId('bootstrap-error')).toBeInTheDocument();
    expect(screen.queryByTestId('bootstrap-retry-tools')).toBeNull();
  });
});

describe('Setting up: live', () => {
  it('Try again puts the line back to running without a reload', async () => {
    const failed = mixed();
    const retried = job({ state: 'running' }, { project: { state: 'done' }, tools: { state: 'running' } });
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      json(init?.method === 'POST' ? retried : failed),
    );
    routed();
    const page = await screen.findByTestId('setting-up');
    await waitFor(() =>
      expect(screen.getByTestId('bootstrap-step-tools')).toHaveAttribute('data-state', 'failed'),
    );
    await userEvent.click(screen.getByTestId('bootstrap-retry-tools'));
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/bootstrap-jobs/${ID}/steps/tools/retry`,
      expect.objectContaining({ method: 'POST' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('bootstrap-step-tools')).toHaveAttribute('data-state', 'running'),
    );
    expect(screen.queryByTestId('bootstrap-error')).toBeNull();
    expect(screen.getByTestId('setting-up')).toBe(page);
  });

  it('follows the job as it runs, shows the ready page, then stops asking', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reads = [
      job({}, { project: { state: 'done' }, tools: { state: 'running' } }),
      job({}, { project: { state: 'done' }, tools: { state: 'done' }, starter: { state: 'running' } }),
      job(
        { state: 'done', doneCount: 8 },
        Object.fromEntries(BOOTSTRAP_STEPS.map((k) => [k, { state: 'done' }])),
      ),
    ];
    let n = 0;
    // only the job reads follow the list; the page-open mark (PUT/DELETE) answers empty
    const isRead = (init?: RequestInit) => !init?.method || init.method === 'GET';
    fetchMock.mockImplementation(async (_u: unknown, init?: RequestInit) =>
      isRead(init) ? json(reads[Math.min(n++, reads.length - 1)]) : new Response(null, { status: 204 }),
    );
    routed();
    await waitFor(() =>
      expect(screen.getByTestId('bootstrap-step-tools')).toHaveAttribute('data-state', 'running'),
    );
    const page = screen.getByTestId('setting-up');
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() =>
      expect(screen.getByTestId('bootstrap-step-tools')).toHaveAttribute('data-state', 'done'),
    );
    expect(screen.getByTestId('bootstrap-step-starter')).toHaveAttribute('data-state', 'running');
    expect(screen.getByTestId('setting-up')).toBe(page);
    expect(screen.getByTestId('bootstrap-live')).toHaveTextContent(
      'title tools: Done. title starter: Running',
    );
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(await screen.findByTestId('setup-ready')).toBeInTheDocument();
    const readCount = () => fetchMock.mock.calls.filter(([, init]) => isRead(init as RequestInit)).length;
    const calls = readCount();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(readCount()).toBe(calls);
  });

  it('stops asking once the page is left', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { unmount } = routed();
    await screen.findByTestId('bootstrap-step-tools');
    await waitFor(() =>
      expect(screen.getByTestId('bootstrap-step-tools')).toHaveAttribute('data-state', 'waiting'),
    );
    unmount();
    const calls = fetchMock.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it('a failed read keeps the last job on screen', async () => {
    let n = 0;
    fetchMock.mockImplementation(async () =>
      n++ === 0 ? json(job()) : new Response('{"error":"down"}', { status: 500 }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    routed();
    await waitFor(() =>
      expect(screen.getByTestId('bootstrap-step-tools')).toHaveAttribute('data-state', 'waiting'),
    );
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(n).toBeGreaterThan(1));
    expect(screen.getByTestId('setting-up')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('bootstrapPollMs: 2 s running, 5 s failed, none when done or unreadable', () => {
    expect(bootstrapPollMs('running', false)).toBe(2_000);
    expect(bootstrapPollMs(undefined, false)).toBe(2_000);
    expect(bootstrapPollMs('failed', false)).toBe(5_000);
    expect(bootstrapPollMs('failed', true)).toBe(5_000);
    expect(bootstrapPollMs('done', false)).toBe(false);
    expect(bootstrapPollMs(undefined, true)).toBe(false);
  });

  it('announces changed lines politely, and nothing on the first read', () => {
    const { rerender } = mount(<BootstrapStepList job={job({}, { tools: { state: 'running' } })} />);
    const live = screen.getByTestId('bootstrap-live');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toHaveTextContent('');
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <BootstrapStepList job={job({ state: 'failed' }, { tools: toolsFailed })} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('bootstrap-live')).toHaveTextContent(
      `title tools: Failed. ${toolsFailed.error.title}`,
    );
  });

  it('stepChanges says only the lines whose state changed', () => {
    const prev = new Map(job().steps.map((s) => [s.key, s.state] as const));
    expect(stepChanges(prev, job().steps)).toBe('');
    expect(stepChanges(new Map(), job().steps)).toBe('');
    expect(stepChanges(prev, job({}, { crew: { state: 'done' } }).steps)).toBe('title crew: Done');
  });
});

describe('Home card and setup page agree', () => {
  it('show the same count and name the same failed line', () => {
    const j = mixed();
    const { unmount } = mount(<SettingUpView job={j} />);
    const pageNow = screen.getByRole('progressbar').getAttribute('aria-valuenow');
    const failedTitle = within(screen.getByTestId('bootstrap-step-tools')).getByText(
      'title tools',
    ).textContent;
    unmount();
    mount(<BootstrapProgressCardView job={j} />);
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(pageNow);
    expect(screen.getByTestId('bootstrap-progress-count')).toHaveTextContent(
      BOOTSTRAP_WORDS.homeNeedsYou(failedTitle ?? ''),
    );
  });
});

describe('Setting up: asking the DevOps engineer to look', () => {
  const failed = (over: Partial<BootstrapStepDto> = {}, devopsName: string | null = 'Forge') =>
    job({ state: 'failed', devopsName }, { tools: { ...toolsFailed, ...over } });

  it('names the DevOps engineer Forge and never Atlas', () => {
    const { container } = mount(<SettingUpView job={failed()} />);
    expect(screen.getByTestId('bootstrap-ask-devops-tools')).toHaveTextContent('Ask Forge to look');
    expect(container.textContent).not.toMatch(/\bAtlas\b/);
  });

  it('shows no ask button when the computer has no DevOps engineer', () => {
    mount(<SettingUpView job={failed({ canAskDevops: false }, null)} />);
    expect(screen.queryByTestId('bootstrap-ask-devops-tools')).toBeNull();
    expect(screen.getByTestId('bootstrap-retry-tools')).toBeInTheDocument();
  });

  it('shows the open request, then the finished one with Try again', () => {
    const rid = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d02';
    const { rerender } = mount(
      <SettingUpView
        job={failed({
          canAskDevops: false,
          devopsHelp: { requestId: rid, state: 'open', text: BOOTSTRAP_WORDS.devopsLooking('Forge') },
        })}
      />,
    );
    const help = screen.getByTestId('bootstrap-devops-help-tools');
    expect(help).toHaveAttribute('data-state', 'open');
    expect(help).toHaveTextContent('Forge is looking. You will get a Desk note.');
    expect(screen.queryByTestId('bootstrap-ask-devops-tools')).toBeNull();
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <SettingUpView
            job={failed({
              devopsHelp: {
                requestId: rid,
                state: 'finished',
                text: BOOTSTRAP_WORDS.devopsFinished('Forge'),
              },
            })}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('bootstrap-devops-help-tools')).toHaveAttribute('data-state', 'finished');
    expect(screen.getByText('Forge has finished looking. Try again.')).toBeInTheDocument();
    expect(screen.getByTestId('bootstrap-retry-tools')).toBeEnabled();
    expect(screen.getByTestId('bootstrap-ask-devops-tools')).toBeInTheDocument();
  });

  it('a stopped request says so and the step can be asked about again', () => {
    mount(
      <SettingUpView
        job={failed({
          devopsHelp: {
            requestId: '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d03',
            state: 'stopped',
            text: BOOTSTRAP_WORDS.devopsStopped('Forge'),
          },
        })}
      />,
    );
    expect(screen.getByTestId('bootstrap-devops-help-tools')).toHaveAttribute('data-state', 'stopped');
    expect(screen.getByTestId('bootstrap-ask-devops-tools')).toBeInTheDocument();
  });
});
