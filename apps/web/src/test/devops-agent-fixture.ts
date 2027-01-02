import type { AgentDto } from '@aom/shared';

/** The `GET /api/agents` answer with one active DevOps engineer on a computer (the name screens show). */
export const devopsAgents = (workstationId: string, name = 'Forge'): { agents: AgentDto[] } => ({
  agents: [
    {
      id: '0192f3a0-0000-7000-8000-0000000000d1',
      orgId: '0192f3a0-0000-7000-8000-0000000000d2',
      hiredForProjectId: null,
      allowedProjectIds: null,
      focusProjectIds: [],
      hiredByUserId: '0192f3a0-0000-7000-8000-0000000000d3',
      managerUserId: '0192f3a0-0000-7000-8000-0000000000d3',
      workstationId,
      name,
      roleKey: 'devops',
      roleVersion: 1,
      seniority: 'senior',
      runtime: 'mock',
      model: 'mock',
      effort: null,
      skills: [],
      permissions: {
        allowedTools: [],
        deniedShellPatterns: [],
        writableGlobs: null,
        mayCommit: false,
        browser: false,
        readOrgRepos: false,
        riskTiers: ['small', 'large'],
        repoIds: null,
      },
      capacity: 1,
      isDevops: true,
      status: 'active',
      hiredAt: '2026-10-01T10:00:00.000Z',
      retiredAt: null,
      lastShiftEndedAt: null,
      activeCards: [],
    },
  ],
});
