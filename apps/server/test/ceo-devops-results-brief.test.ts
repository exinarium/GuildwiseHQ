import { describe, expect, it } from 'vitest';
import { devopsResultsSection } from '../src/ceo/brief.ts';

describe('the devops results in Ada brief', () => {
  it('shows the commands and the summary of a finished request', () => {
    const text = devopsResultsSection([
      {
        reason: 'devops_result',
        subject_id: 'abcdef12-0000',
        detail: {
          status: 'done',
          summary: 'Fixed the test database',
          commands: ['pnpm db:reset'],
          cardRef: 'GWP-1',
        },
      },
    ]);
    expect(text).toContain('done');
    expect(text).toContain('Fixed the test database');
    expect(text).toContain('pnpm db:reset');
    expect(text).toContain('GWP-1');
  });

  it('shows the reason of a cancelled request, also from a task follow-up', () => {
    const text = devopsResultsSection([
      {
        reason: 'task_follow_up',
        subject_id: 'task-1',
        detail: {
          changed: 'DevOpsRequestCancelled',
          result: { status: 'cancelled', summary: 'x', commands: [], reason: 'owner stopped it' },
        },
      },
    ]);
    expect(text).toContain('cancelled');
    expect(text).toContain('owner stopped it');
  });

  it('is absent when no wake carries a result', () => {
    expect(devopsResultsSection([{ reason: 'daily_review', subject_id: 'x', detail: {} }])).toBeNull();
  });
});
