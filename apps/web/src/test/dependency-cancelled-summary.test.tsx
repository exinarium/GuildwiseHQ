import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DependencyCancelledSummary } from '../components/DependencyCancelledSummary.tsx';

describe('the desk summary of a cancelled dependency', () => {
  it('names the cancelled card and its kind, and says the card waits', () => {
    render(
      <DependencyCancelledSummary
        data={{ cancelledRef: 'P5-14', cancelledTitle: 'Base work', kind: 'order', builtOnSha: null }}
      />,
    );
    const text = screen.getByTestId('dependency-cancelled-summary').textContent ?? '';
    expect(text).toContain('P5-14 Base work (only the order)');
    expect(text).toContain('carries none of its code');
    expect(text).toContain('does not merge');
  });

  it("says when the branch carries the cancelled card's commit, and through which card", () => {
    render(
      <DependencyCancelledSummary
        data={{ cancelledRef: 'P5-14', kind: 'code', builtOnSha: 'a'.repeat(40), viaRef: 'P5-15' }}
      />,
    );
    expect(screen.getByTestId('dependency-cancelled-carries').textContent).toContain(
      `${'a'.repeat(12)} through P5-15: it never lands through this card`,
    );
  });

  it('renders nothing without the facts', () => {
    const { container } = render(<DependencyCancelledSummary data={null} />);
    expect(container.innerHTML).toBe('');
  });
});
