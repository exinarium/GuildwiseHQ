import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { CiBlockedBlock } from '../components/desk/CiBlockedBlock.tsx';
import { CiHoldBanner } from '../components/environments/CiHoldBanner.tsx';

const HOST = 'a'.repeat(40);
const CORE = 'b'.repeat(40);
const RUN = '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11';

const repo = (repoName: string, commit: string, state: string, role: 'deploy' | 'submodule') => ({
  repoId: null,
  repoName,
  commit,
  role,
  state: state as never,
  ciRunId: null,
  reason: state === 'error' ? 'the workstation was offline' : null,
});

describe('environment card: a deploy held by the CI gate', () => {
  it('failing: "Blocked: CI failing" names the failing repositories and links each to its CI checks', () => {
    render(
      <CiHoldBanner
        env="uat"
        ci={{
          runId: RUN,
          state: 'failing',
          commit: HOST,
          repos: [
            repo('cloud', HOST, 'passed', 'deploy'),
            repo('core', CORE, 'failed', 'submodule'),
            repo('lib', CORE, 'error', 'submodule'),
          ],
        }}
      />,
    );
    const banner = screen.getByTestId('env-ci-uat');
    expect(banner.textContent).toContain('Blocked: CI failing in core, lib');
    expect(screen.getByTestId('env-ci-repo-uat-lib').textContent).toContain(
      'could not run (the workstation was offline)',
    );
    expect(banner.textContent).not.toContain('failing in cloud');
    expect(screen.getByTestId('env-ci-repo-uat-core').textContent).toContain('bbbbbbb: failed');
    expect(screen.getByTestId('env-ci-repo-uat-cloud').textContent).toContain('passed');
    expect(screen.getByRole('link', { name: 'core' }).getAttribute('href')).toBe('#ci-core');
    expect(banner.textContent).toContain('by itself once CI passes');
  });

  it('pending: "Waiting for CI checks"', () => {
    render(
      <CiHoldBanner
        env="uat"
        ci={{ runId: RUN, state: 'pending', commit: HOST, repos: [repo('cloud', HOST, 'running', 'deploy')] }}
      />,
    );
    expect(screen.getByTestId('env-ci-uat').textContent).toContain('Waiting for CI checks');
    expect(screen.getByTestId('env-ci-repo-uat-cloud').textContent).toContain('running');
  });

  it('no hold: nothing is shown', () => {
    const { container } = render(<CiHoldBanner env="uat" ci={null} />);
    expect(container.textContent).toBe('');
  });
});

describe('Desk: UAT is blocked because CI fails', () => {
  it('lists each failing repository with its jobs, failing step, log lines and a link', () => {
    render(
      <MemoryRouter>
        <CiBlockedBlock
          data={{
            projectId: 'p',
            env: 'uat',
            runId: RUN,
            repos: [
              {
                repoName: 'cloud',
                commit: HOST,
                state: 'failed',
                link: '/p/GWC/environments#ci-cloud',
                jobs: [
                  {
                    name: 'test',
                    status: 'failed',
                    summary: 'step 2 "Unit tests" failed (exit 1)',
                    failingStep: { name: 'Unit tests', command: 'pnpm test' },
                    logTail: ['FAIL src/a.test.ts', 'token ***'],
                  },
                ],
              },
              {
                repoName: 'core',
                commit: CORE,
                state: 'error',
                link: '/p/GWC/environments#ci-core',
                jobs: [],
              },
            ],
          }}
        />
      </MemoryRouter>,
    );
    const repos = screen.getAllByTestId('desk-ci-repo');
    expect(repos).toHaveLength(2);
    expect(repos[0]?.textContent).toContain('cloud');
    expect(repos[0]?.textContent).toContain('aaaaaaa');
    const job = screen.getByTestId('desk-ci-job');
    expect(job.textContent).toContain('Failing step: Unit tests');
    expect(job.textContent).toContain('pnpm test');
    expect(job.textContent).toContain('FAIL src/a.test.ts');
    expect(repos[1]?.textContent).toContain('CI could not run on this commit.');
    const links = screen.getAllByTestId('desk-ci-link');
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      '/p/GWC/environments#ci-cloud',
      '/p/GWC/environments#ci-core',
    ]);
  });

  it('recommends the open fix card with a link when the server names one, and nothing without', () => {
    const repos = [{ repoName: 'cloud', commit: HOST, state: 'failed', link: '', jobs: [] }];
    const { unmount } = render(
      <MemoryRouter>
        <CiBlockedBlock
          data={{
            projectId: 'p',
            env: 'uat',
            repos,
            fixCards: [{ ref: 'GWC-12', title: 'Fix CI: unit tests', status: 'in_build' }],
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('desk-ci-fix-recommendation').textContent).toBe(
      'Recommended: work on the open fix card GWC-12 "Fix CI: unit tests" (in build).',
    );
    expect(screen.getByTestId('desk-ci-fix-recommended').getAttribute('href')).toBe('/cards/GWC-12');
    unmount();
    render(
      <MemoryRouter>
        <CiBlockedBlock data={{ projectId: 'p', env: 'uat', repos }} />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('desk-ci-fix-recommendation')).toBeNull();
    expect(screen.getByTestId('desk-ci-repo').textContent).toContain('CI fails on this commit.');
  });

  it('shows nothing without repositories', () => {
    const { container } = render(
      <MemoryRouter>
        <CiBlockedBlock data={{}} />
      </MemoryRouter>,
    );
    expect(container.textContent).toBe('');
  });
});
