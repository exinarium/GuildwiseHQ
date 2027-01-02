import type { PlatformPauseDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { PlatformTeamOverview } from '../api/queries/platformTeam.ts';
import { PlatformTeamPanels } from '../components/platform/PlatformTeamPanels.tsx';

const pause = (over: Partial<PlatformPauseDto>): PlatformPauseDto => ({
  id: crypto.randomUUID(),
  projectId: null,
  projectKey: null,
  workflowKey: null,
  stageId: null,
  workstationId: null,
  workstationName: null,
  reason: 'a bug',
  source: 'manual',
  severity: 'critical',
  bugCardId: null,
  bugCardRef: null,
  createdAt: new Date().toISOString(),
  resumedAt: null,
  resumeReason: null,
  ...over,
});

const overview = (pauses: PlatformPauseDto[]): PlatformTeamOverview =>
  ({
    team: {},
    canManage: false,
    bugs: [],
    pauses,
    grants: [],
    pins: [],
    audit: [],
  }) as unknown as PlatformTeamOverview;

describe('platform team panels: pauses', () => {
  it('names the scope of a pause in plain words: project, stage and computer', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PlatformTeamPanels
          data={overview([
            pause({ projectKey: 'APP', stageId: 'build', workstationId: 'w1', workstationName: 'Desk' }),
          ])}
        />
      </QueryClientProvider>,
    );
    const list = screen.getByTestId('platform-pauses');
    expect(list).toHaveTextContent('project APP, stage build, computer Desk');
    expect(list.textContent).not.toMatch(/workstation/i);
  });
});
