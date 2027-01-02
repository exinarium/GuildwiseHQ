import type { JourneyDefinition } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { StepSettings } from '../components/journeys/StepSettings.tsx';
import { addStep } from '../lib/journeys.ts';

const def = (): JourneyDefinition =>
  ({
    name: 'J',
    description: '',
    recordType: 'client',
    firstStepId: 'a',
    steps: [{ kind: 'workflow', id: 'a', label: 'Build', workflowKey: null, fieldsIn: [] }],
    handoffs: [],
  }) as unknown as JourneyDefinition;

const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );

describe('Review on GitHub step', () => {
  it('is added reviewing the change of the previous card', () => {
    const d = addStep(def(), 'pr_review', 'Review on GitHub');
    expect(d.steps.at(-1)).toEqual({
      kind: 'pr_review',
      id: 'review_on_github',
      label: 'Review on GitHub',
      source: { from: 'previous_card' },
    });
  });

  it('switches to a branch and sets the branch', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const d = addStep(def(), 'pr_review', 'Review on GitHub');
    const { rerender } = wrap(
      <StepSettings def={d} step={d.steps.at(-1)!} onStep={(p) => patches.push(p)} />,
    );
    expect(screen.getByText(/Findings never stop the journey/)).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText('What to review'), 'branch');
    expect(patches.at(-1)).toEqual({ source: { from: 'branch', repoId: null, branch: null } });
    const step = { ...d.steps.at(-1)!, source: { from: 'branch', repoId: null, branch: null } } as never;
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <StepSettings def={d} step={step} onStep={(p) => patches.push(p)} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await userEvent.type(screen.getByLabelText('Branch'), 'm');
    expect(patches.at(-1)).toEqual({ source: { from: 'branch', repoId: null, branch: 'm' } });
  });
});
