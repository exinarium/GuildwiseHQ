import { type ProjectPlan, type Workability, workabilityNobodyText } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { WorkabilityWarning } from '../components/WorkabilityWarning.tsx';
import { CrewCoverage } from '../pages/new-project/PlanView.tsx';

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';

describe('a step nobody on the team does', () => {
  it('says so and offers Hire for that role', () => {
    const w: Workability = {
      ok: false,
      level: 'blocked',
      reason: workabilityNobodyText('architect'),
      hire: { roleKey: 'architect' },
      nobody: true,
    };
    render(
      <MemoryRouter>
        <WorkabilityWarning workability={w} projectId={PROJECT} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Waits for an architect: nobody on this team does that')).toBeTruthy();
    const link = screen.getByTestId('workability-hire');
    expect(link.textContent).toBe('Hire');
    expect(link.getAttribute('href')).toContain('hire=architect');
    expect(link.getAttribute('href')).toContain(`projectId=${PROJECT}`);
  });

  it('uses "a" before a consonant', () => {
    expect(workabilityNobodyText('tester')).toBe('Waits for a tester: nobody on this team does that');
  });
});

describe('plan screen crew line', () => {
  const plan = (preset: string, chosen = 'nextjs') =>
    ({ crew: { preset }, builtWith: { chosen } }) as unknown as Pick<ProjectPlan, 'crew' | 'builtWith'>;

  it('Solo builder says what it leaves out', () => {
    render(<CrewCoverage plan={plan('solo')} />);
    expect(screen.getByTestId('plan-crew-coverage').textContent).toBe(
      'Solo builder: no architect, tester or writer, so no design step; the BA plans, the reviewer also tests and the builder writes the docs.',
    );
  });

  it('Product crew says the builder writes the docs', () => {
    render(<CrewCoverage plan={plan('product')} />);
    expect(screen.getByTestId('plan-crew-coverage').textContent).toBe(
      'Product crew: no writer, so the builder writes the docs.',
    );
  });

  it('a full crew shows no line', () => {
    const { container } = render(<CrewCoverage plan={plan('full')} />);
    expect(container.textContent).toBe('');
  });
});
