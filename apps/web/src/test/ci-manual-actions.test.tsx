import type { EnvCiManualDto, RunCiNowResponse } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CiManualActions, lastManualCheckText } from '../components/delivery/CiManualActions.tsx';
import { CiBlockedActions } from '../components/desk/CiBlockedActions.tsx';
import { ToastProvider } from '../components/ui.tsx';

const run = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn());
const status = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock('../api/queries/ci-manual.ts', async (orig) => ({
  ...(await orig<typeof import('../api/queries/ci-manual.ts')>()),
  useRunCiNow: () => ({ mutate: run, isPending: false, error: null }),
  useCreateCiFixCard: () => ({ mutate: create, isPending: false, error: null }),
}));
vi.mock('../api/queries/environments.ts', () => ({
  useEnvStatus: () => ({ data: status.data }),
}));

const CHECK = '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11';
const STREAK = '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c12';
const CARD = '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c13';

const manual = (over: Partial<EnvCiManualDto> = {}): EnvCiManualDto => ({
  requiresCi: true,
  canRunCi: true,
  manualCheck: null,
  streak: { id: STREAK, since: '2026-12-05T10:00:00.000Z' },
  fixCards: [],
  ...over,
});

const view = (ui: React.ReactNode) =>
  render(
    <MemoryRouter>
      <ToastProvider>{ui}</ToastProvider>
    </MemoryRouter>,
  );

beforeEach(() => {
  run.mockReset();
  create.mockReset();
  status.data = undefined;
});

describe('Run CI now and the fix card', () => {
  it('shows nothing to a viewer who may not run CI', () => {
    const { container } = view(
      <CiManualActions
        projectId="p"
        env="uat"
        ciManual={manual({ canRunCi: false })}
        failingRepos={['web']}
      />,
    );
    expect(container.textContent).toBe('');
  });

  it('Run CI now runs CI for the environment, and is disabled while a manual check runs', async () => {
    const { unmount } = view(
      <CiManualActions projectId="p" env="uat" ciManual={manual()} failingRepos={['web']} />,
    );
    await userEvent.click(screen.getByTestId('ci-run-now-uat'));
    expect(run.mock.calls[0]?.[0]).toBe('uat');
    unmount();
    view(
      <CiManualActions
        projectId="p"
        env="uat"
        ciManual={manual({
          manualCheck: {
            checkId: CHECK,
            by: 'Ada',
            at: '2026-12-05T10:00:00.000Z',
            settled: false,
            verdict: null,
          },
        })}
        failingRepos={['web']}
      />,
    );
    expect((screen.getByTestId('ci-run-now-uat') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/CI is running \(started by Ada\)/)).toBeTruthy();
  });

  it('with one failing repository, creates one card at once', async () => {
    view(<CiManualActions projectId="p" env="uat" ciManual={manual()} failingRepos={['web']} />);
    await userEvent.click(screen.getByTestId('ci-fix-create-uat'));
    expect(create.mock.calls[0]?.[0]).toEqual({ env: 'uat', split: 'one' });
  });

  it('with several failing repositories, asks one card or one per repository', async () => {
    view(<CiManualActions projectId="p" env="uat" ciManual={manual()} failingRepos={['host', 'core']} />);
    await userEvent.click(screen.getByTestId('ci-fix-create-uat'));
    expect(create).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('ci-fix-per-repo-uat'));
    expect(create.mock.calls[0]?.[0]).toEqual({ env: 'uat', split: 'per_repo' });
  });

  it('once the card exists, offers Open fix card and never Create again', () => {
    view(
      <CiManualActions
        projectId="p"
        env="uat"
        ciManual={manual({
          fixCards: [
            { id: CARD, ref: 'GWP-9', title: 'Fix failing CI: web', status: 'draft', repoName: 'web' },
          ],
        })}
        failingRepos={['web']}
      />,
    );
    expect(screen.queryByTestId('ci-fix-create-uat')).toBeNull();
    expect(screen.getByTestId('ci-fix-open-uat').getAttribute('href')).toBe('/cards/GWP-9');
    expect(screen.getByTestId('ci-fix-line-uat').textContent).toContain('GWP-9 (draft)');
  });

  it('without a failing streak there is no fix card action', () => {
    view(<CiManualActions projectId="p" env="uat" ciManual={manual({ streak: null })} failingRepos={[]} />);
    expect(screen.queryByTestId('ci-fix-create-uat')).toBeNull();
    expect(screen.getByTestId('ci-run-now-uat')).toBeTruthy();
  });

  it('says what a settled manual check found', () => {
    const at = '2026-12-05T10:00:00.000Z';
    expect(lastManualCheckText(manual())).toBeNull();
    expect(
      lastManualCheckText(
        manual({ manualCheck: { checkId: CHECK, by: 'A', at, settled: true, verdict: 'passed' } }),
      ),
    ).toBe('Last manual check: passed.');
    expect(
      lastManualCheckText(
        manual({ manualCheck: { checkId: CHECK, by: 'A', at, settled: true, verdict: 'failed' } }),
      ),
    ).toContain('failed');
  });
});

describe('the toast after Run CI now', () => {
  it('names what runs, what is not checked and what could not start', async () => {
    const { runCiNowText } = await import('../api/queries/ci-manual.ts');
    const r: RunCiNowResponse = {
      checkId: CHECK,
      alreadyRunning: false,
      commit: 'a'.repeat(40),
      heldDeploy: true,
      targets: [
        { repoName: 'web', commit: 'a'.repeat(40), shortSha: 'aaaaaaa', state: 'started', reason: null },
        {
          repoName: 'core',
          commit: 'b'.repeat(40),
          shortSha: 'bbbbbbb',
          state: 'refused',
          reason: 'offline',
        },
      ],
      notChecked: ['docs'],
    };
    expect(runCiNowText(r)).toBe(
      'Running CI for web (aaaaaaa). Not checked: docs. Could not start: core (offline).',
    );
  });
});

describe('Desk: the actions on the CI blocked item', () => {
  it('come from the live environment status, not from the stored item data', () => {
    status.data = [
      {
        env: 'uat',
        ci: { runId: CHECK, state: 'failing', commit: null, repos: [] },
        ciManual: manual({
          fixCards: [{ id: CARD, ref: 'GWP-9', title: 't', status: 'draft', repoName: null }],
        }),
      },
    ];
    view(<CiBlockedActions data={{ projectId: 'p', env: 'uat', repos: [] }} />);
    expect(screen.getByTestId('desk-ci-blocked-actions')).toBeTruthy();
    expect(screen.getByTestId('ci-fix-open-uat').getAttribute('href')).toBe('/cards/GWP-9');
  });

  it('show nothing before the status is known', () => {
    const { container } = view(<CiBlockedActions data={{ projectId: 'p', env: 'uat' }} />);
    expect(container.textContent).toBe('');
  });
});
