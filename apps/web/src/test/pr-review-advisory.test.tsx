import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupFindings } from '../components/pull-requests/finding-groups.ts';
import { PullRequests } from '../components/pull-requests/PullRequestsPage.tsx';

afterEach(() => vi.unstubAllGlobals());

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
const ORG = '0192f3a0-0000-7000-8000-0000000000a1';
const PR_ID = '0192f3a0-0000-7000-8000-000000000301';
const fid = (n: number) => `0192f3a0-0000-7000-8000-0000000005${String(n).padStart(2, '0')}`;
const project = {
  id: PROJECT,
  orgId: ORG,
  key: 'TOY',
  name: 'Toy',
  workflowKey: 'code',
  rank: 1,
  branchPrefix: 'aom/',
  workingBranch: 'main',
  subCategories: [],
  vaultFolder: null,
  architecturalGlobs: [],
  e2eGlobs: [],
  status: 'active',
  createdAt: '2026-10-01T10:00:00.000Z',
  myRole: 'owner',
};
const pr = (over: Record<string, unknown> = {}, run: Record<string, unknown> = {}) => ({
  id: PR_ID,
  repoId: '0192f3a0-0000-7000-8000-0000000000b1',
  repoName: 'toy',
  changeId: '1',
  url: 'https://github.com/acme/toy/pull/1',
  title: 'Change 1',
  author: 'dev',
  openedAt: '2026-11-10T10:00:00.000Z',
  state: 'reviewed',
  reviewedAt: '2026-11-12T10:03:12.000Z',
  reviewer: 'first',
  reviewersHidden: false,
  unmarkedCount: 0,
  reviewerToken: 'present',
  manualAction: null,
  lastRun: {
    state: 'posted',
    startedAt: '2026-11-12T10:00:00.000Z',
    finishedAt: '2026-11-12T10:03:12.000Z',
    durationMs: 192_000,
    timeoutMs: 600_000,
    error: null,
    code: null,
    postedCount: 5,
    reviewUrl: null,
    ...run,
  },
  ...over,
});
const finding = (n: number, over: Record<string, unknown> = {}) => ({
  id: fid(n),
  prReviewId: PR_ID,
  runId: '0192f3a0-0000-7000-8000-000000000601',
  rank: n,
  severity: 'medium',
  path: `src/f${n}.ts`,
  line: n,
  title: `Finding ${n}`,
  body: 'text',
  postedAt: '2026-11-12T10:03:12.000Z',
  reviewUrl: null,
  mark: 'useful',
  markedAt: '2026-11-12T11:00:00.000Z',
  reviewers: [],
  canMark: true,
  kind: 'defect',
  secondOpinion: false,
  secondOpinionReason: null,
  status: 'open',
  fixedAt: null,
  fixedNote: null,
  ...over,
});

function renderPage(prDto: unknown, findings: unknown[] = []) {
  const fetchMock = vi.fn(async (url: string) => {
    let body: unknown = {};
    if (url === '/api/auth/me')
      body = { user: { id: 'u1' }, activeOrg: { id: ORG, role: 'owner', features: {} }, orgs: [] };
    else if (url === '/api/projects') body = { projects: [project] };
    else if (url === `/api/projects/${PROJECT}/pull-requests`) body = { pullRequests: [prDto] };
    else if (url === `/api/projects/${PROJECT}/reviewer-precision`) body = { reviewers: [] };
    else if (url === `/api/pr-reviews/${PR_ID}/findings`) body = { findings, reviewersRevealed: true };
    else if (url === `/api/pr-reviews/${PR_ID}/held-back`)
      body = {
        runId: 'r',
        findings: [
          {
            id: fid(90),
            rank: 6,
            severity: 'low',
            path: 'db/migrations/9_x.sql',
            line: 1,
            title: 'Held migration',
            body: 'text',
            kind: 'scope',
            secondOpinion: true,
            secondOpinionReason: 'It changes a database migration.',
          },
        ],
      };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/p/TOY/pull-requests']}>
        <Routes>
          <Route path="/p/:projectKey/pull-requests" element={<PullRequests />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('groupFindings', () => {
  it('puts open second-look findings first, then kinds in order, then fixed; drops empty groups', () => {
    const groups = groupFindings([
      { id: 'a', kind: 'test' as const, secondOpinion: false, status: 'open' as const },
      { id: 'b', kind: 'scope' as const, secondOpinion: true, status: 'open' as const },
      { id: 'c', kind: 'defect' as const, secondOpinion: false, status: 'fixed' as const },
      { id: 'd', secondOpinion: false },
      { id: 'e', kind: 'criteria' as const, secondOpinion: false, status: 'open' as const },
      { id: 'f', kind: 'defect' as const, secondOpinion: true, status: 'fixed' as const },
    ]);
    expect(groups.map((g) => [g.key, g.findings.map((f) => f.id)])).toEqual([
      ['second_look', ['b']],
      ['defect', ['d']],
      ['criteria', ['e']],
      ['test', ['a']],
      ['fixed', ['c', 'f']],
    ]);
  });
  it('returns no groups for no findings', () => {
    expect(groupFindings([])).toEqual([]);
  });
});

describe('advisory review on the Pull requests tab', () => {
  it('shows second-look findings first with their reason, kind groups in order, and fixed findings with the note', async () => {
    renderPage(pr({}, { secondOpinionCount: 1 }), [
      finding(1, { kind: 'bloat' }),
      finding(2, { kind: 'defect' }),
      finding(3, {
        kind: 'criteria',
        secondOpinion: true,
        secondOpinionReason: 'It changes sign-in: worth a second opinion.',
      }),
      finding(4, { kind: 'test' }),
      finding(5, { kind: 'scope', status: 'fixed', fixedNote: 'Fixed in abc1234.' }),
    ]);
    fireEvent.click(await screen.findByRole('button', { name: /Show 5 posted findings/ }));
    await screen.findByTestId('posted-group-second_look');
    const order = Array.from(document.querySelectorAll('[data-testid^="posted-group-"]')).map((el) =>
      el.getAttribute('data-testid'),
    );
    expect(order).toEqual([
      'posted-group-second_look',
      'posted-group-defect',
      'posted-group-bloat',
      'posted-group-test',
      'posted-group-fixed',
    ]);
    const second = screen.getByTestId('posted-group-second_look');
    expect(within(second).getByRole('heading').textContent).toBe('Worth a second look (1)');
    expect(within(second).getByText('[Medium] Finding 3')).toBeTruthy();
    expect(screen.getByTestId(`second-look-reason-${fid(3)}`).textContent).toBe(
      'Why: It changes sign-in: worth a second opinion.',
    );
    const fixed = screen.getByTestId('posted-group-fixed');
    expect(within(fixed).getByText('Fixed')).toBeTruthy();
    expect(within(fixed).getByText('[Medium] Finding 5').tagName).toBe('S');
    expect(screen.getByTestId(`fixed-note-${fid(5)}`).textContent).toBe('Fixed in abc1234.');
    expect(screen.getByTestId('pr-review-detail-1').textContent).toMatch(/1 worth a second look/);
  });

  it('old findings without a kind are listed as defects', async () => {
    const legacy = finding(1);
    for (const k of ['kind', 'secondOpinion', 'secondOpinionReason', 'status', 'fixedAt', 'fixedNote'])
      delete (legacy as Record<string, unknown>)[k];
    renderPage(pr({}, { postedCount: 1 }), [legacy]);
    fireEvent.click(await screen.findByRole('button', { name: /Show 1 posted finding/ }));
    const defects = await screen.findByTestId('posted-group-defect');
    expect(within(defects).getByText('[Medium] Finding 1')).toBeTruthy();
    expect(screen.queryByTestId('posted-group-fixed')).toBeNull();
  });

  it('a follow-up round says what it reviewed and how many earlier findings it closed', async () => {
    renderPage(pr({}, { followUp: { sinceSha: 'abcdef1234567890' }, closedCount: 2 }));
    const detail = await screen.findByTestId('pr-review-detail-1');
    expect(detail.textContent).toMatch(/follow-up on new commits since abcdef1: 2 earlier findings closed/);
  });

  const followUp = (state: string, extra: Record<string, unknown> = {}) =>
    pr(
      {},
      {
        state,
        postedCount: 0,
        allPostedCount: 3,
        reviewUrl: null,
        followUp: { sinceSha: 'abcdef1234567890' },
        closedCount: null,
        lastPostedReviewUrl: 'https://github.com/acme/toy/pull/1#pullrequestreview-9',
        ...extra,
      },
    );

  it.each([
    ['running', /follow-up review of the new commits is running/],
    ['completed', /follow-up review of the new commits finished, posting the comments/],
    ['unchanged', /No new commits since the last review/],
    ['timed_out', /follow-up review of the new commits was not posted: the run timed out after 10 minutes/],
  ])('a %s follow-up round says so and keeps the link to the last review', async (state, text) => {
    renderPage(followUp(state));
    const detail = await screen.findByTestId('pr-review-detail-1');
    expect(screen.getByTestId('pr-review-follow-up-1').textContent).toMatch(text);
    expect(detail.textContent).not.toMatch(/0 comments/);
    expect(within(detail).getByRole('link', { name: 'View the last review on GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/acme/toy/pull/1#pullrequestreview-9',
    );
    // the earlier rounds' findings stay listed
    expect(screen.getByRole('button', { name: /Show 3 posted findings/ })).toBeTruthy();
  });

  it('a failed follow-up round is shown as an alert with its error', async () => {
    renderPage(followUp('failed', { error: 'the host answered 500', code: 'error' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(
      /follow-up review of the new commits failed\. No comments were posted\./,
    );
    expect(alert.textContent).toMatch(/the host answered 500/);
    expect(screen.getByText('Needs attention')).toBeTruthy();
  });

  it('a reviewed pull request offers Review new commits', async () => {
    renderPage(pr({ manualAction: { kind: 'review_again', previousRunId: null } }));
    const btn = await screen.findByTestId('pr-review-trigger-1');
    expect(btn.textContent).toBe('Review new commits');
    fireEvent.click(btn);
    expect(await screen.findByText(/Reviews only the commits since the last review/)).toBeTruthy();
  });

  it('held-back findings show their kind and the second-look reason', async () => {
    renderPage(pr({}, { findingsCount: 6, heldBackCount: 1, findingsCap: 5, changedLines: 500 }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 held-back finding' }));
    expect(await screen.findByText('Held migration')).toBeTruthy();
    expect(screen.getByText('Kind: Scope')).toBeTruthy();
    expect(screen.getByText('Worth a second look')).toBeTruthy();
    expect(screen.getByText('Why: It changes a database migration.')).toBeTruthy();
  });
});
