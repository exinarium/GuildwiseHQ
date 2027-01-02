import { ASSISTANT_PACK_CHECK_NAME, CHECKS_MAX, UNIT_SUITES_MAX } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import type { Ctx } from '../src/context.ts';
import type { Queryable } from '../src/db/sql.ts';
import { devopsCardBrief, repairChecksOf } from '../src/runner-gateway/brief.ts';

const REPO = '0192f3a0-0000-7000-8000-000000000001';
const OTHER = '0192f3a0-0000-7000-8000-000000000002';

const suite = (name: string, kind: string, o: Record<string, unknown> = {}) => ({
  name,
  repoId: REPO,
  cmd: ['pnpm', name],
  kind,
  ...o,
});

const project = (suites: unknown[]) => ({ integration_tests: { mode: 'local', suites } });

describe('repairChecksOf', () => {
  it("lists the repository's confirmed checks and unit suites, then the assistant pack check", () => {
    const out = repairChecksOf(
      project([
        suite('typecheck', 'check'),
        suite('lint', 'check'),
        suite('unit apps/runner', 'unit'),
        suite('integration api', 'integration'),
        suite('e2e web', 'e2e'),
      ]),
      REPO,
    );
    expect(out.map((c) => [c.name, c.kind])).toEqual([
      ['typecheck', 'check'],
      ['lint', 'check'],
      ['unit apps/runner', 'unit'],
      [ASSISTANT_PACK_CHECK_NAME, 'pack'],
    ]);
    expect(out[0]).toMatchObject({ suite: { name: 'typecheck', cmd: ['pnpm', 'typecheck'] } });
  });

  it('never lists E2E or integration suites, unconfirmed suites or those of another repository', () => {
    const out = repairChecksOf(
      project([
        suite('integration api', 'integration'),
        suite('e2e web', 'e2e'),
        suite('proposed lint', 'check', { confirmed: false }),
        suite('proposed unit', 'unit', { confirmed: false }),
        suite('other typecheck', 'check', { repoId: OTHER }),
        suite('other unit', 'unit', { repoId: OTHER }),
      ]),
      REPO,
    );
    expect(out.map((c) => c.name)).toEqual([ASSISTANT_PACK_CHECK_NAME]);
  });

  it('always has the assistant pack check, also with no or unreadable settings', () => {
    expect(repairChecksOf({}, REPO)).toEqual([{ name: ASSISTANT_PACK_CHECK_NAME, kind: 'pack' }]);
    expect(repairChecksOf({ integration_tests: { suites: 'garbage' } }, REPO)).toEqual([
      { name: ASSISTANT_PACK_CHECK_NAME, kind: 'pack' },
    ]);
  });

  it('keeps to the handoff caps (checks and unit suites) and never more than 50 entries', () => {
    const many = [
      ...Array.from({ length: 15 }, (_, i) => suite(`check ${i}`, 'check')),
      ...Array.from({ length: 15 }, (_, i) => suite(`unit ${i}`, 'unit')),
    ];
    const out = repairChecksOf(project(many), REPO);
    expect(out.filter((c) => c.kind === 'check')).toHaveLength(CHECKS_MAX);
    expect(out.filter((c) => c.kind === 'unit')).toHaveLength(UNIT_SUITES_MAX);
    expect(out.length).toBeLessThanOrEqual(50);
    expect(out.at(-1)?.name).toBe(ASSISTANT_PACK_CHECK_NAME);
  });
});

describe('devopsCardBrief', () => {
  it('reads only the project columns the brief needs and sends the restartable checks and project path', async () => {
    const seen: string[] = [];
    const pool = {
      query: async (text: string) => {
        seen.push(text);
        if (/FROM cards WHERE id=\$1 AND org_id/.test(text))
          return {
            rows: [
              {
                id: 'c1',
                ref: 'GWP-1',
                title: 'Fix it',
                card_type: 'bug',
                status: 'open',
                fields: {},
                project_id: 'p1',
                repo_id: REPO,
                branch_name: 'card/gwp-1',
              },
            ],
          };
        if (text.includes('FROM projects'))
          return {
            rows: [
              {
                key: 'GWP',
                name: 'Guild',
                working_branch: 'main',
                ...project([suite('typecheck', 'check')]),
              },
            ],
          };
        if (text.includes('FROM project_repos'))
          return { rows: [{ name: 'hq', working_branch: 'development', project_path: 'apps/web' }] };
        return { rows: [] };
      },
    } as unknown as Queryable;
    const brief = await devopsCardBrief({ pool } as unknown as Ctx, 'c1', 'org');
    const projectQuery = seen.find((t) => t.includes('FROM projects')) ?? '';
    expect(projectQuery).not.toContain('SELECT *');
    expect(projectQuery).toContain('integration_tests');
    expect(brief?.project).toEqual({ key: 'GWP', name: 'Guild' });
    expect(brief?.projectPath).toBe('apps/web');
    expect(brief?.workingBranch).toBe('development');
    expect(brief?.repairChecks?.map((c) => c.name)).toEqual(['typecheck', ASSISTANT_PACK_CHECK_NAME]);
  });
});
