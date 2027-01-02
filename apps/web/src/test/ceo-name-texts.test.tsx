import { withCeoName } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { meKey } from '../api/queries/auth.ts';
import { turnInFlightText } from '../api/queries/ceo.ts';
import { ProjectPolicyPanel } from '../components/ProjectPolicyPanel.tsx';
import { chatErrorText } from '../lib/chatErrorText.ts';
import { CEO_MODE_HELP, CEO_MODE_LABEL, SOURCE_LABEL, waitingText } from '../lib/discovery.ts';
import { actionLabel, actionTilesFor, describeAction } from '../lib/schedules.ts';

const baTask = { kind: 'ba_task', prompt: 'List what is open' } as Parameters<typeof describeAction>[0];

describe("texts that name the CEO use the CEO's name, Ada when none is set", () => {
  it('the "still answering" notice', () => {
    expect(turnInFlightText('Max')).toBe(
      'Max is still answering. Wait for the reply, or press Stop, then try again.',
    );
  });

  it('the retired daily-report chat', () => {
    expect(chatErrorText('ba_reports_retired', 'Max')).toBe(
      'Max writes your daily report now. This conversation is read-only: ask Max instead.',
    );
    expect(chatErrorText('ba_reports_retired')).toContain('Ada writes your daily report now');
  });

  it('the "Ask the CEO" automation', () => {
    expect(describeAction(baTask, 'Max')).toBe('Ask Max: List what is open');
    expect(describeAction(baTask)).toBe('Ask Ada: List what is open');
    expect(actionLabel(baTask, 'Max')).toBe('Ask Max');
    const tile = actionTilesFor(false, 'Max').main.find((t) => t.id === 'ba_task');
    expect(tile).toMatchObject({
      label: 'Ask Max',
      description: 'Max does a task you describe (read-only) and reports to your desk.',
    });
  });

  it('the discovery choices and answer sources', () => {
    expect(withCeoName(CEO_MODE_LABEL.joint, 'Max')).toBe('With Max');
    expect(withCeoName(CEO_MODE_LABEL.ceo_prep, 'Max')).toBe('Max prepares first');
    expect(withCeoName(CEO_MODE_HELP.joint, 'Max')).toBe(
      'After each question Max proposes an answer. You confirm, edit or override it.',
    );
    expect(withCeoName(SOURCE_LABEL.owner_override, 'Max')).toBe('You answered instead of Max');
    expect(waitingText({ waitingFor: 'review', facilitatorName: 'Mia', ceoName: 'Max' })).toBe(
      "Review Max's answers",
    );
    expect(waitingText({ waitingFor: 'review', facilitatorName: 'Mia', ceoName: null })).toBe(
      "Review Ada's answers",
    );
  });

  it('a project panel names the CEO by the name the organization gave it', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    qc.setQueryData(meKey, {
      user: { id: 'u1' },
      activeOrg: { id: 'o1', role: 'member', features: {}, ceoName: 'Max' },
    });
    render(
      <QueryClientProvider client={qc}>
        <ProjectPolicyPanel
          projectId="p1"
          project={{ testWithoutEnvironment: false, decisionsProjectOnly: false } as never}
          canChange={false}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/When on, HR and Max cannot promote/)).toBeInTheDocument();
    expect(screen.queryByText(/the CEO/)).toBeNull();
  });
});
