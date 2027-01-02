import type { ProjectRepoDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { LocalCodeStatus } from '../components/LocalCodeStatus.tsx';

const ID = '0192f3a0-0000-7000-8000-0000000000';
const repo = (over: Partial<ProjectRepoDto> = {}): ProjectRepoDto =>
  ({
    id: `${ID}01`,
    projectId: `${ID}02`,
    name: 'toy',
    remoteUrl: '/data/local-origins/toy-a1b2c3.git',
    remoteUrlNormalized: 'data/local-origins/toy-a1b2c3',
    workingBranch: 'main',
    removedAt: null,
    local: { workstationId: `${ID}11`, workstationName: 'Sam’s PC' },
    ...over,
  }) as ProjectRepoDto;
const wrap = (r: ProjectRepoDto, canMove = true) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <LocalCodeStatus projectId={`${ID}02`} projectName="Toy" repo={r} canMove={canMove} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
const at = '2026-10-10T10:00:00.000Z';

describe('code kept on this computer', () => {
  it('shows where the code lives, the no-pull-requests state and Connect GitHub', () => {
    wrap(repo());
    expect(screen.getByText('On Sam’s PC for now')).toBeTruthy();
    expect(screen.getByTestId('no-pull-requests').textContent).toBe(
      'Pull requests are not available until you connect a git host',
    );
    expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeTruthy();
  });

  it('renders nothing for a hosted repository', () => {
    const { container } = wrap(repo({ local: null }));
    expect(container.textContent).toBe('');
  });

  it('shows the moving state without a button', () => {
    wrap(repo({ move: { id: `${ID}21`, status: 'moving', error: null, targetName: null, at } }));
    expect(screen.getByTestId('move-moving').textContent).toContain('Moving to GitHub…');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the host’s reason when the move failed, and offers Try again', () => {
    wrap(
      repo({
        move: { id: `${ID}21`, status: 'failed', error: 'remote: Permission denied', targetName: null, at },
      }),
    );
    expect(screen.getByTestId('move-failed').textContent).toContain('remote: Permission denied');
    expect(screen.getByTestId('move-failed').textContent).toContain('nothing was lost');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('sends the person to sign in on the computer that holds the code while waiting for GitHub', () => {
    wrap(repo({ move: { id: `${ID}21`, status: 'waiting_for_host', error: null, targetName: null, at } }));
    const link = screen.getByRole('link', { name: 'Connect GitHub' });
    expect(link.getAttribute('href')).toContain(`/settings/code?computer=${ID}11&service=github&connect=1`);
  });
});
