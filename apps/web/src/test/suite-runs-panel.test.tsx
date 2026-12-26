import type { ProjectDetailResponse } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SuiteRunsPanel, suiteRunLabel } from '../components/SuiteRunsPanel.tsx';

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
const project = {
  id: PROJECT,
  orgId: '0192f3a0-0000-7000-8000-0000000000a1',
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
} as ProjectDetailResponse['project'];

const counts = (o = {}) => ({ passed: 0, failed: 0, skipped: 0, notRun: 0, timedOut: 0, total: 0, ...o });
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const RUNS = {
  runs: [
    {
      id: 'a',
      cardId: 'c1',
      cardRef: 'TOY-1',
      status: 'running',
      verdict: null,
      commit: 'abcdef123456',
      attempt: 1,
      reason: null,
      progress: {
        phase: 'batch_started',
        batch: { seq: 2, of: 5, targets: ['chromium', 'mobile'] },
        counts: counts({ passed: 40, failed: 1 }),
      },
      summary: null,
      queuedAt: '2026-12-20T10:00:00.000Z',
      finishedAt: null,
    },
    {
      id: 'b',
      cardId: 'c2',
      cardRef: 'TOY-2',
      status: 'done',
      verdict: 'incomplete',
      commit: '1234567890ab',
      attempt: 1,
      reason: null,
      progress: null,
      summary: {
        wallMs: 7_200_000,
        counts: counts({ passed: 90, notRun: 4, total: 94 }),
        batches: [
          {
            seq: 1,
            targets: ['chromium'],
            runsIn: 'sandbox',
            status: 'passed',
            durationMs: 600_000,
            reason: null,
          },
          {
            seq: 2,
            targets: ['deploy-setup'],
            runsIn: 'docker',
            status: 'not_run',
            durationMs: 0,
            reason: 'not run: no Docker',
          },
        ],
        notRun: [{ what: 'deploy-setup', reason: 'not run: no Docker', tests: 4 }],
        scopeReport: {
          scope: {
            e2e: true,
            e2eAreasOff: ['billing'],
            docker: true,
            hosted: true,
            units: false,
            desktop: false,
          },
          ran: [],
          ranAsSetup: [{ name: 'auth', neededBy: ['cards'] }],
          excluded: [
            { part: 'e2e', name: 'billing', reason: 'off_in_setting', selected: false },
            { part: 'units', name: 'core', reason: 'covered_by_ci', selected: false },
            { part: 'hosted', reason: 'not_available', selected: true, detail: 'curl not installed' },
          ],
        },
      },
      queuedAt: '2026-12-20T08:00:00.000Z',
      finishedAt: '2026-12-20T10:00:00.000Z',
    },
  ],
};

describe('suite runs in the full suite panel', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (String(url).endsWith('/suite-runs') ? json(RUNS) : json({}))),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  function renderIt() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <SuiteRunsPanel projectId={PROJECT} />
      </QueryClientProvider>,
    );
  }

  it('shows the batch in progress with the counts so far', async () => {
    renderIt();
    const row = await screen.findByTestId('suite-run-TOY-1');
    expect(within(row).getByText('Running')).toBeInTheDocument();
    expect(screen.getByTestId('suite-run-batch-TOY-1')).toHaveTextContent('Batch 2 of 5: chromium, mobile');
    expect(row).toHaveTextContent('40 passed, 1 failed');
  });

  it('shows the final summary with every batch and the not-run list', async () => {
    renderIt();
    const row = await screen.findByTestId('suite-run-TOY-2');
    expect(within(row).getByText('Incomplete')).toBeInTheDocument();
    expect(row).toHaveTextContent('Wall time 120 min');
    expect(within(screen.getByTestId('suite-batches-TOY-2')).getAllByRole('row')).toHaveLength(3);
    expect(screen.getByTestId('suite-notrun-TOY-2')).toHaveTextContent(
      'deploy-setup: not run: no Docker (4 tests)',
    );
  });

  it('lists the excluded parts with their reasons and marks a selected part that did not run', async () => {
    renderIt();
    const box = await screen.findByTestId('suite-excluded-TOY-2');
    expect(box).toHaveTextContent('End-to-end projects "billing": off in project setting');
    expect(box).toHaveTextContent('Unit suites "core": covered by CI');
    expect(box).toHaveTextContent(
      'Hosted build: not run (not available on this computer: curl not installed)',
    );
    expect(box).toHaveTextContent('Ran as setup (off in project setting, needed by cards): auth');
    expect(box).toHaveTextContent('1 selected, not run');
  });

  it('never calls a timed out, lost or unfinished job passed', () => {
    expect(suiteRunLabel({ status: 'timed_out', verdict: 'passed' })).toBe('timed_out');
    expect(suiteRunLabel({ status: 'lost', verdict: null })).toBe('lost');
    expect(suiteRunLabel({ status: 'done', verdict: null })).toBe('incomplete');
    expect(suiteRunLabel({ status: 'done', verdict: 'passed' })).toBe('passed');
  });
});
