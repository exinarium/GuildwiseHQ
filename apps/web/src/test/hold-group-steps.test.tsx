import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GroupSteps } from '../components/WorkstationHoldDeskItem.tsx';

/** Grouped approvals: a group shows as one item with its numbered steps and what runs without a yes. */
describe('GroupSteps', () => {
  it('renders the numbered actions and the steps that need no yes', () => {
    render(
      <GroupSteps
        actions={['install Node.js 22.23.5 (checksum-verified download)', 'install dependencies of App']}
        ranWithout={['App cloned at ~/code/app']}
      />,
    );
    const box = screen.getByTestId('hold-group-steps');
    const items = within(box)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual([
      'install Node.js 22.23.5 (checksum-verified download)',
      'install dependencies of App',
      'App cloned at ~/code/app',
    ]);
    expect(within(box).getByText('Runs without your yes:')).toBeTruthy();
  });

  it('renders nothing for a single hold', () => {
    const { container } = render(<GroupSteps actions={[]} ranWithout={[]} />);
    expect(container.innerHTML).toBe('');
  });
});
