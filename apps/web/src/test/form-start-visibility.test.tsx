import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { SubmissionStart } from '../components/forms/SubmissionsList.tsx';
import { StartedByForms } from '../pages/JourneyDesigner.tsx';
import { submissionLink } from '../pages/JourneyInstance.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
afterEach(cleanup);

const inRouter = (node: React.ReactNode) => render(<MemoryRouter>{node}</MemoryRouter>);

describe('the journey page names the form that starts it', () => {
  it('links each form to its Share tab', () => {
    inRouter(<StartedByForms forms={[{ formId: ID(1), title: 'Leave request' }]} />);
    const line = screen.getByTestId('journey-started-by-forms');
    expect(line.textContent).toBe('Started when someone fills in Leave request');
    expect(screen.getByRole('link', { name: 'Leave request' }).getAttribute('href')).toBe(
      `/forms/${ID(1)}?tab=share`,
    );
  });

  it('shows nothing when no form starts it', () => {
    inRouter(<StartedByForms forms={[]} />);
    expect(screen.queryByTestId('journey-started-by-forms')).toBeNull();
  });
});

describe('the link from a run or a card to the answers', () => {
  it('opens the Share tab at the submission', () => {
    expect(submissionLink(ID(1), ID(2))).toBe(`/forms/${ID(1)}?tab=share#submission-${ID(2)}`);
  });
});

describe('what a submission started', () => {
  const base = { cause: null, instanceId: null, recordName: null, cardId: null, cardRef: null } as const;
  it('a run links to the run page with the record name', () => {
    inRouter(
      <SubmissionStart
        start={{ ...base, status: 'started', instanceId: ID(3), recordName: 'Leave request #1 · 2026-12-30' }}
      />,
    );
    const link = screen.getByRole('link', { name: 'Leave request #1 · 2026-12-30' });
    expect(link.getAttribute('href')).toBe(`/journeys/instances/${ID(3)}`);
  });

  it('a card links to the card', () => {
    inRouter(<SubmissionStart start={{ ...base, status: 'started', cardId: ID(4), cardRef: 'TOY-7' }} />);
    expect(screen.getByRole('link', { name: 'TOY-7' }).getAttribute('href')).toBe('/cards/TOY-7');
  });

  it('a held submission says why it waits', () => {
    inRouter(<SubmissionStart start={{ ...base, status: 'held', cause: 'limit' }} />);
    expect(screen.getByTestId('submission-start').textContent).toBe('Waiting: the hourly limit was reached');
  });
});
