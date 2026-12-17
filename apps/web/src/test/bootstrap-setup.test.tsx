import { BOOTSTRAP_STEPS, type BootstrapJobDto, type BootstrapStepDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProgressCardView } from '../components/bootstrap/BootstrapProgressCard.tsx';
import { SettingUpView, SetupReady } from '../pages/new-project/SettingUp.tsx';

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
afterEach(() => vi.unstubAllGlobals());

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
          { state: 'failed' },
          {
            tools: {
              state: 'failed',
              canRetry: true,
              canSkip: true,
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
    await userEvent.click(screen.getByText('Ask Atlas to look'));
    expect(await screen.findByText('Atlas is looking. You will get a Desk note.')).toBeInTheDocument();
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
