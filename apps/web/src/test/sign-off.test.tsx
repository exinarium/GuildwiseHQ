import type { ProjectRepoDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommitAsPanel } from '../components/CommitAsPanel.tsx';
import { RepoSignOffControl } from '../components/RepoSignOffControl.tsx';
import { ToastProvider } from '../components/ui.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const PROJECT = ID(1);
const REPO = ID(10);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Row = {
  repoId: string;
  repoName: string;
  override: boolean | null;
  effective: boolean;
  detected: { reason: string } | null;
};
const calls: Array<{ method: string; url: string; body?: any }> = [];
let state: { commitAs: null; clones: []; signOff: boolean; signOffRepos: Row[] };
const row = (over: Partial<Row> = {}): Row => ({
  repoId: REPO,
  repoName: 'web',
  override: null,
  effective: false,
  detected: null,
  ...over,
});

beforeEach(() => {
  calls.length = 0;
  state = { commitAs: null, clones: [], signOff: false, signOffRepos: [row()] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method: init.method ?? 'GET', url, body });
      if (init.method === 'PUT' && String(url).endsWith('/sign-off'))
        state = {
          ...state,
          signOff: body.signOff,
          signOffRepos: state.signOffRepos.map((r) => ({ ...r, effective: r.override ?? body.signOff })),
        };
      return json(state);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (el: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>{el}</ToastProvider>
    </QueryClientProvider>,
  );

const repo = (over: Partial<ProjectRepoDto> = {}): ProjectRepoDto =>
  ({
    id: REPO,
    projectId: PROJECT,
    name: 'web',
    remoteUrl: 'https://github.com/acme/web.git',
    remoteUrlNormalized: 'github.com/acme/web',
    workingBranch: 'main',
    removedAt: null,
    signOff: null,
    signOffEffective: false,
    ...over,
  }) as ProjectRepoDto;

describe('Sign off commits (project toggle)', () => {
  it('is off by default and saves the new value through the API', async () => {
    const user = userEvent.setup();
    wrap(<CommitAsPanel projectId={PROJECT} canEdit />);
    const toggle = await screen.findByTestId('sign-off-toggle');
    expect(toggle).not.toBeChecked();
    expect(screen.getByTestId('sign-off-state')).toHaveTextContent('Off');
    await user.click(toggle);
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toBeTruthy());
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.url).toContain(`/projects/${PROJECT}/sign-off`);
    expect(put?.body).toEqual({ signOff: true });
    await waitFor(() => expect(screen.getByTestId('sign-off-state')).toHaveTextContent('On'));
  });

  it('cannot be changed by someone who may not edit', async () => {
    wrap(<CommitAsPanel projectId={PROJECT} canEdit={false} />);
    expect(await screen.findByTestId('sign-off-toggle')).toBeDisabled();
  });
});

describe('Sign off commits (repository override)', () => {
  it('shows the value in effect and inherits by default', async () => {
    state = { ...state, signOff: true, signOffRepos: [row({ effective: true })] };
    wrap(<RepoSignOffControl projectId={PROJECT} repo={repo({ signOffEffective: true })} canEdit />);
    expect(await screen.findByTestId('repo-sign-off-state-web')).toHaveTextContent('Sign-off: On');
    const select = screen.getByTestId('repo-sign-off-web') as HTMLSelectElement;
    expect(select.value).toBe('inherit');
    expect(await screen.findByRole('option', { name: 'Inherit (project: On)' })).toBeInTheDocument();
  });

  it('sends true, false and null for On, Off and Inherit', async () => {
    const user = userEvent.setup();
    wrap(<RepoSignOffControl projectId={PROJECT} repo={repo()} canEdit />);
    const select = await screen.findByTestId('repo-sign-off-web');
    await user.selectOptions(select, 'on');
    await waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1));
    await user.selectOptions(select, 'off');
    await user.selectOptions(select, 'inherit');
    await waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(3));
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
      { signOff: true },
      { signOff: false },
      { signOff: null },
    ]);
  });

  it('shows the DCO hint only when the value in effect is off and the repository asks for a sign-off', async () => {
    state = { ...state, signOffRepos: [row({ detected: { reason: '.github/workflows/dco.yml' } })] };
    const { unmount } = wrap(<RepoSignOffControl projectId={PROJECT} repo={repo()} canEdit />);
    expect(await screen.findByTestId('repo-sign-off-hint-web')).toHaveTextContent(
      'This repository asks for a DCO sign-off (.github/workflows/dco.yml).',
    );
    unmount();
    // on: no hint
    state = {
      ...state,
      signOffRepos: [row({ effective: true, detected: { reason: '.github/workflows/dco.yml' } })],
    };
    wrap(
      <RepoSignOffControl
        projectId={PROJECT}
        repo={repo({ signOff: true, signOffEffective: true })}
        canEdit
      />,
    );
    await screen.findByTestId('repo-sign-off-state-web');
    expect(screen.queryByTestId('repo-sign-off-hint-web')).toBeNull();
  });

  it('shows no hint when nothing was detected', async () => {
    wrap(<RepoSignOffControl projectId={PROJECT} repo={repo()} canEdit />);
    await screen.findByTestId('repo-sign-off-state-web');
    expect(screen.queryByTestId('repo-sign-off-hint-web')).toBeNull();
  });
});
