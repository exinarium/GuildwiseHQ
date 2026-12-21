import { describe, expect, it } from 'vitest';
import { DevopsCommandLogEntrySchema } from '../src/api/least-privilege.ts';
import { DevopsAuditEntrySchema } from '../src/protocol/runner.ts';
import { maintenanceDocTargetProblem } from '../src/vaults/index.ts';

const ORG = '11111111-1111-4111-8111-111111111111';

describe('maintenanceDocTargetProblem', () => {
  it('allows a document inside the project docs folder', () => {
    expect(
      maintenanceDocTargetProblem('projects/gwp/docs/GW2-07-INVOLVEMENT-LEVELS.md', 'projects/gwp'),
    ).toBeNull();
    expect(maintenanceDocTargetProblem('projects/gwp/docs/design/boards.html', 'projects/gwp')).toBeNull();
  });

  it.each([
    ['../x.md', 'plain path'],
    ['/etc/x.md', 'plain path'],
    ['projects/gwp/../../x.md', 'plain path'],
    ['projects/gwp/docs/.git/x.md', 'plain path'],
    ['projects\\gwp\\docs\\x.md', 'plain path'],
    ['projects/other/docs/x.md', 'documents go inside projects/gwp/docs/'],
    ['projects/gwp/x.md', 'documents go inside projects/gwp/docs/'],
    ['projects/gwp/.mcp.json', 'documents go inside projects/gwp/docs/'],
    ['projects/gwp/docs/.claude/x.md', 'agent settings'],
    ['projects/gwp/docs/delivery/x.md', 'agent settings, delivery'],
    ['projects/gwp/docs/Trust/x.md', 'trust'],
    ['projects/gwp/docs/.mcp.json', 'secret files'],
    ['projects/gwp/docs/.env', 'secret files'],
    ['projects/gwp/docs/.env.local', 'secret files'],
    ['projects/gwp/docs/api-token.json', 'secret files'],
    ['projects/gwp/docs/id_rsa', 'secret files'],
    ['projects/gwp/docs/run.sh', 'not a document type'],
    ['projects/gwp/docs/README', 'not a document type'],
  ])('refuses %s', (path, why) => {
    const problem = maintenanceDocTargetProblem(path, 'projects/gwp');
    expect(problem).toContain(`refusing the path ${path}`);
    expect(problem).toContain(why);
  });
});

describe('maintenance entries in the DevOps log', () => {
  const base = {
    at: '2026-12-20T10:00:00.000Z',
    sessionRef: 'shift-1',
    decision: 'allowed' as const,
    rule: 'maintenance:vault.document.write',
    command: 'Maintenance permission: wrote projects/gwp/docs/a.md',
  };
  const action = {
    action: 'vault.document.write' as const,
    target: 'vault GWP (GWP)',
    path: 'projects/gwp/docs/a.md',
    size: 12,
    source: { card: 'GWP-346', branch: 'b', commit: 'abc1234' },
    result: 'created' as const,
  };

  it('accepts the maintenance object and still requires the organization', () => {
    expect(
      DevopsAuditEntrySchema.safeParse({ ...base, kind: 'maintenance', orgId: ORG, maintenance: action })
        .success,
    ).toBe(true);
    expect(
      DevopsAuditEntrySchema.safeParse({ ...base, kind: 'maintenance', maintenance: action }).success,
    ).toBe(false);
    expect(
      DevopsAuditEntrySchema.safeParse({
        ...base,
        kind: 'maintenance',
        orgId: ORG,
        maintenance: { ...action, result: 'deleted' },
      }).success,
    ).toBe(false);
  });

  it('the log entry carries it too', () => {
    const row = {
      id: '1',
      workstationId: ORG,
      workstationName: 'pc',
      at: base.at,
      kind: 'maintenance',
      shiftKind: 'devops',
      decision: 'allowed',
      rule: base.rule,
      command: base.command,
      orgId: ORG,
      maintenance: action,
    };
    expect(DevopsCommandLogEntrySchema.parse(row).maintenance?.result).toBe('created');
    const { maintenance: _m, ...plain } = row;
    expect(DevopsCommandLogEntrySchema.parse(plain).maintenance).toBeUndefined();
  });
});
