import type { ProjectDetailResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FullSuitePanel } from '../components/FullSuitePanel.tsx';
import { OwnerApprovalPanel } from '../components/OwnerApprovalPanel.tsx';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const project = (over: Record<string, unknown> = {}) =>
  ({
    id: '0192f3a0-0000-7000-8000-0000000000b1',
    workflowKey: 'code',
    leanTeam: true,
    ownerApprovalPolicy: 'large_or_high_risk',
    fullSuiteAfterFinalize: false,
    ...over,
  }) as unknown as ProjectDetailResponse['project'];

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('lean team project settings', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue(json({}));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());
  const last = () => {
    const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    return { url, method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined };
  };

  it('asks for the owner approval of large and high-risk cards by default and can ask for every card', async () => {
    const user = userEvent.setup();
    wrap(<OwnerApprovalPanel projectId="p1" project={project()} canChange />);
    expect(screen.getByTestId('owner-approval-state')).toHaveTextContent('Large and high-risk cards');
    expect(screen.queryByTestId('upgrade-lean-button')).toBeNull(); // no upgrade step: code v6 follows automatically
    await user.click(screen.getByTestId('owner-approval-always'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(last()).toMatchObject({
      url: expect.stringContaining('/projects/p1/owner-approval'),
      method: 'PUT',
      body: { policy: 'always' },
    });
  });

  it('is read-only for a member who cannot change settings', () => {
    wrap(<OwnerApprovalPanel projectId="p1" project={project()} canChange={false} />);
    expect(screen.getByTestId('owner-approval-always')).toBeDisabled();
    expect(screen.getByTestId('owner-approval-readonly')).toBeInTheDocument();
  });

  it('shows the high-risk and large switches on by default; the owner turns high risk off after a confirmation', async () => {
    const user = userEvent.setup();
    wrap(<OwnerApprovalPanel projectId="p1" project={project({ myRole: 'owner' })} canChange />);
    expect(screen.getByTestId('owner-approval-high-risk')).toBeChecked();
    expect(screen.getByTestId('owner-approval-large')).toBeChecked();
    expect(screen.queryByTestId('owner-approval-high-risk-warning')).toBeNull();
    await user.click(screen.getByTestId('owner-approval-high-risk'));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('owner-approval-high-risk-confirm')).toHaveTextContent(/confirm it's you/);
    await user.click(screen.getByTestId('owner-approval-high-risk-confirm-off'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(last()).toMatchObject({
      url: expect.stringContaining('/projects/p1/high-risk-approval'),
      method: 'PUT',
      body: { required: false },
    });
  });

  it('the large switch writes the merge policy (off = merge large changes without approval)', async () => {
    const user = userEvent.setup();
    wrap(<OwnerApprovalPanel projectId="p1" project={project({ myRole: 'owner' })} canChange />);
    await user.click(screen.getByTestId('owner-approval-large'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(last()).toMatchObject({
      url: expect.stringContaining('/projects/p1/merge-policy'),
      body: { mergeLargeWithoutApproval: true },
    });
  });

  it('while high risk is off it warns with who and when, and the history lists the changes', () => {
    wrap(
      <OwnerApprovalPanel
        projectId="p1"
        project={project({
          myRole: 'owner',
          ownerApprovalHighRisk: false,
          ownerApprovalHighRiskChanged: { byName: 'Pat Owner', at: '2026-12-01T10:00:00.000Z' },
        })}
        canChange
        history={[
          {
            setting: 'high_risk',
            from: true,
            to: false,
            byName: 'Pat Owner',
            at: '2026-12-01T10:00:00.000Z',
          },
        ]}
      />,
    );
    expect(screen.getByTestId('owner-approval-high-risk')).not.toBeChecked();
    expect(screen.getByTestId('owner-approval-high-risk-warning')).toHaveTextContent(
      /Owner approval for high-risk cards is off\. Turned off by Pat Owner/,
    );
    expect(screen.getByTestId('owner-approval-state')).toHaveTextContent('Large cards only');
    expect(screen.getByTestId('owner-approval-history')).toHaveTextContent(
      /Pat Owner turned owner approval for high-risk cards off/,
    );
  });

  it('the switches are read-only for anyone but the project owner, also an organization admin', () => {
    wrap(<OwnerApprovalPanel projectId="p1" project={project({ myRole: 'manager' })} canChange />);
    expect(screen.getByTestId('owner-approval-high-risk')).toBeDisabled();
    expect(screen.getByTestId('owner-approval-large')).toBeDisabled();
    expect(screen.getByTestId('owner-approval-switches-readonly')).toBeInTheDocument();
    // "Every card" keeps its own rule
    expect(screen.getByTestId('owner-approval-always')).toBeEnabled();
  });

  it('shows nothing for a project whose workflow is not the lean team flow (no upgrade button either)', () => {
    wrap(<OwnerApprovalPanel projectId="p1" project={project({ leanTeam: false })} canChange />);
    expect(screen.queryByTestId('owner-approval-always')).toBeNull();
    expect(screen.queryByTestId('upgrade-lean-button')).toBeNull();
  });

  it('the full suite has a button that starts it by hand', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(json({ cardId: 'c1', ref: 'TOY-9' }, 201));
    wrap(<FullSuitePanel projectId="p1" project={project()} canChange />);
    await user.click(screen.getByTestId('full-suite-run'));
    await waitFor(() => expect(screen.getByTestId('full-suite-started')).toHaveTextContent('Started TOY-9'));
    expect(last()).toMatchObject({ url: expect.stringContaining('/projects/p1/full-suite'), method: 'POST' });
  });
});
