import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CiComparisonBlock } from '../components/CiComparisonBlock.tsx';

const comparison = {
  commit: 'c'.repeat(40),
  counts: { filed: 2, sandboxOnly: 1, alreadyOpen: 1, overLimit: 0 },
  sandboxOnly: [
    {
      test: 'apps/server/test/a.test.ts',
      suite: 'server',
      message: 'boom\nstack',
      job: 'CI / Server tests',
      url: 'https://github.com/o/r/actions/runs/1/job/2',
    },
  ],
  sources: [
    { source: 'hosted' as const, state: 'result' },
    { source: 'guildwise' as const, state: 'not_configured', detail: 'no CI checks approved' },
  ],
};

describe('CiComparisonBlock', () => {
  it('shows the counts, the sources and the Only on the computer list with a link to the CI job', () => {
    render(<CiComparisonBlock comparison={comparison} testId="ci" />);
    const block = within(screen.getByTestId('ci'));
    expect(block.getByText('Filed: 2')).toBeTruthy();
    expect(block.getByText('Only on the computer: 1')).toBeTruthy();
    expect(block.getByText('Not filed for other reasons: 1')).toBeTruthy();
    expect(block.getByText(/GitHub Actions: result/)).toBeTruthy();
    expect(block.getByText('Only on the computer (1)')).toBeTruthy();
    expect(block.queryByText(/Sandbox only/)).toBeNull();
    expect(block.getByRole('link', { name: 'CI / Server tests' }).getAttribute('href')).toBe(
      'https://github.com/o/r/actions/runs/1/job/2',
    );
  });
  it('renders nothing without a comparison', () => {
    const { container } = render(<CiComparisonBlock comparison={null} testId="ci" />);
    expect(container.innerHTML).toBe('');
  });
});
