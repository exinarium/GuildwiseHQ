import { describe, expect, it } from 'vitest';
import { canReadConsultation } from '../src/authz/index.ts';
import { ConsultationReportEntrySchema, clipLine } from '../src/consultations/audit.ts';
import { formatLedgerMatches } from '../src/protocol/ipc.ts';

const c = (projectIds: string[], participantAgentIds: string[] = []) => ({
  orgId: 'org1',
  projectIds,
  participantAgentIds,
});
const user = (orgRole: 'owner' | 'admin' | 'member' | null, projects: string[] = []) =>
  ({ kind: 'user', orgRole, activeProjectIds: new Set(projects) }) as const;
const agent = (agentId: string, allowed: string[] | null, orgId = 'org1') =>
  ({ kind: 'agent', agentId, orgId, allowedProjectIds: allowed }) as const;

describe('canReadConsultation', () => {
  it('lets an Owner or Admin read every consultation of the organization, also project-less ones', () => {
    for (const role of ['owner', 'admin'] as const) {
      expect(canReadConsultation(user(role), c(['A', 'B']))).toBe(true);
      expect(canReadConsultation(user(role), c([]))).toBe(true);
    }
  });

  it('lets a member read only when on every touched project, never a project-less one', () => {
    expect(canReadConsultation(user('member', ['A']), c(['A']))).toBe(true);
    expect(canReadConsultation(user('member', ['A']), c(['A', 'B']))).toBe(false);
    expect(canReadConsultation(user('member', ['A']), c(['B']))).toBe(false);
    expect(canReadConsultation(user('member', ['A']), c([]))).toBe(false);
  });

  it('lets an agent read its own consultations and those whose every project it may work on', () => {
    expect(canReadConsultation(agent('x', ['A']), c(['A']))).toBe(true);
    expect(canReadConsultation(agent('x', ['A']), c(['A', 'B']))).toBe(false);
    expect(canReadConsultation(agent('x', ['A']), c(['B'], ['x']))).toBe(true);
    expect(canReadConsultation(agent('x', null), c(['B']))).toBe(true);
    expect(canReadConsultation(agent('x', null), c([]))).toBe(false);
    expect(canReadConsultation(agent('x', null, 'org2'), c(['A']))).toBe(false);
  });
});

describe('the report entry and the ledger match', () => {
  it('has no field for the turns of a consultation', () => {
    expect(Object.keys(ConsultationReportEntrySchema.shape)).not.toContain('turns');
    expect(Object.keys(ConsultationReportEntrySchema.shape)).not.toContain('parts');
  });

  it('clips a text to one line', () => {
    expect(clipLine('a\n b   c', 10)).toBe('a b c');
    expect(clipLine('abcdefghijkl', 5)).toBe('abcd…');
  });

  it('names the consultation an entry came from', () => {
    const text = formatLedgerMatches([
      { id: 'e1', scope: 'decision', title: 'Order', body: 'GWP-1 first', consultationId: 'c1' },
      { id: 'e2', scope: 'feature', title: 'Other', body: 'x' },
    ]);
    expect(text).toContain('(id e1, from consultation c1)');
    expect(text).toContain('(id e2)');
  });
});
