import type { AgentTestRunDto } from '@aom/shared';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AgentTestRuns } from '../components/runs/AgentTestRuns.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const CARD = ID(1);
const run = (over: Partial<AgentTestRunDto>): AgentTestRunDto => ({
  runId: ID(2),
  status: 'failed',
  reason: null,
  files: ['apps/runner/test/a.test.ts'],
  place: null,
  headSha: 'c'.repeat(40),
  agentId: ID(3),
  agentName: 'Bea',
  role: 'builder',
  suites: [
    {
      name: 'runner',
      outcome: 'failed',
      reason: null,
      passed: 9,
      failed: 1,
      skipped: 0,
      durationMs: 112_000,
      failing: [{ file: 'test/a.test.ts', name: 'refuses a symlink', message: 'expected refused' }],
      outputTail: null,
      log: 'runner.log',
      files: ['test/a.test.ts'],
    },
  ],
  tested: {
    base: '1a2b3c4'.padEnd(40, '0'),
    merges: [{ ref: 'GWP-1', commit: '5d6e7f8'.padEnd(40, '0') }],
    commit: '9a8b7c6'.padEnd(40, '0'),
    tree: 'e'.repeat(40),
  },
  conflict: null,
  requestedAt: '2026-12-24T10:00:00.000Z',
  startedAt: '2026-12-24T10:00:40.000Z',
  finishedAt: '2026-12-24T10:02:50.000Z',
  durationMs: 130_000,
  logAttachmentIds: { runner: ID(9) },
  ...over,
});

describe('AgentTestRuns', () => {
  it('shows nothing without runs', () => {
    const { container } = render(<AgentTestRuns cardId={CARD} runs={[]} />);
    expect(container.textContent).toBe('');
  });

  it('shows the state, the files, who asked, per suite failing tests, the tested commits, the time and the log', () => {
    render(
      <AgentTestRuns
        cardId={CARD}
        runs={[
          run({}),
          run({ runId: ID(4), status: 'queued', place: 0, suites: [], tested: null, durationMs: null }),
        ]}
      />,
    );
    const [failed, queued] = screen.getAllByTestId('agent-test-run');
    expect(failed?.dataset.status).toBe('failed');
    const f = within(failed as HTMLElement);
    expect(f.getByText('failed')).toBeTruthy();
    expect(f.getByText('apps/runner/test/a.test.ts')).toBeTruthy();
    expect(f.getByText(/by Bea \(builder\)/)).toBeTruthy();
    expect(f.getByText(/1 failed/)).toBeTruthy();
    expect(f.getByText(/refuses a symlink: expected refused/)).toBeTruthy();
    expect(f.getByTestId('agent-test-run-tested').textContent).toContain('1a2b3c4');
    expect(f.getByTestId('agent-test-run-tested').textContent).toContain('5d6e7f8');
    expect(f.getByTestId('agent-test-run-tested').textContent).toContain('9a8b7c6');
    expect(f.getByText(/ran 2m 10s/)).toBeTruthy();
    expect(f.getByTestId('agent-test-run-log').getAttribute('href')).toContain(ID(9));
    expect(within(queued as HTMLElement).getByText('queued (place 1)')).toBeTruthy();
  });
});
