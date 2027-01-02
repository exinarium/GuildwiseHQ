import type { ConflictMove } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { conflictResult, conflictSetAsideAlert } from '../src/commands/conflict-result.ts';
import { conflictChecksNotRunOf } from '../src/runner-gateway/brief.ts';

// GWP-164: the wording and status of a conflict request from the runner's measurement, and the not-run checks in briefs.

const base = { target: 'card', branch: 'guildwise/gwp-1-fix', repoPath: '/src/core' } as const;
const REF = 'refs/guildwise/quarantine/0190a000-0000-7000-8000-000000000009/conflict/GWP-1-a1';

describe('conflictResult', () => {
  it('without a measurement the agent summary stands and the request is done', () => {
    expect(conflictResult('Resolved: kept both', undefined)).toEqual({
      status: 'done',
      summary: 'Resolved: kept both',
    });
  });

  it('applied: done, names the move and every check that did not run', () => {
    const move: ConflictMove = {
      ...base,
      status: 'applied',
      sha: 'abcdef0123456789abcdef0123456789abcdef01',
      checksNotRun: [{ name: 'typecheck', command: 'pnpm typecheck', reason: 'missing tool: tsc' }],
    };
    const r = conflictResult('Resolved: kept both', move);
    expect(r.status).toBe('done');
    expect(r.summary).toContain('Applied: the runner moved guildwise/gwp-1-fix to abcdef0123.');
    expect(r.summary).toContain(
      'Checks that did not run before the move (review and test run them again):\n- typecheck (pnpm typecheck): missing tool: tsc',
    );
  });

  it('set aside: failed, says "Set aside", the reason and the quarantine branch; never "Resolved:"', () => {
    const move: ConflictMove = {
      ...base,
      status: 'set_aside',
      reason: 'the checks refused the resolution: lint: failed (exit 3) without naming a file',
      refusedBy: 'check',
      quarantineRef: REF,
      checksNotRun: [],
    };
    const r = conflictResult('Resolved: kept both', move);
    expect(r.status).toBe('failed');
    expect(r.summary.startsWith('Set aside:')).toBe(true);
    expect(r.summary).toContain('lint: failed (exit 3)');
    expect(r.summary).toContain(`quarantine branch ${REF} in /src/core`);
    expect(r.summary).not.toMatch(/Resolved:/);
    expect(r.summary).toContain("DevOps's note: kept both");
  });

  it('not applied: failed, never "Resolved:"', () => {
    const r = conflictResult('Resolved: x', {
      ...base,
      status: 'not_applied',
      reason: 'the resolution could not be read',
      checksNotRun: [],
    });
    expect(r.status).toBe('failed');
    expect(r.summary.startsWith('Not applied:')).toBe(true);
    expect(r.summary).not.toMatch(/Resolved:/);
  });
});

describe('conflictSetAsideAlert', () => {
  it('says set aside, gives the reason and names the quarantine branch', () => {
    const a = conflictSetAsideAlert(
      {
        ...base,
        status: 'set_aside',
        reason: 'the resolution restores an earlier tree',
        refusedBy: 'guard',
        quarantineRef: REF,
        checksNotRun: [],
      },
      'GWP-1',
    );
    expect(a.title).toBe('GWP-1: the conflict resolution was set aside');
    expect(a.body).toContain('Reason (a safety guard): the resolution restores an earlier tree.');
    expect(a.body).toContain(`\`${REF}\``);
    expect(a.body).toContain(`git -C /src/core log -1 ${REF}`);
    expect(`${a.title}\n${a.body}`).not.toMatch(/Resolved/);
  });
});

describe('conflictChecksNotRunOf', () => {
  const mr = { checksNotRun: [{ name: 'lint', command: 'pnpm lint', reason: 'missing tool' }, { bad: 1 }] };
  it('reaches the review and test stages, not build', () => {
    expect(conflictChecksNotRunOf(mr, 'merge_review')).toEqual([
      { name: 'lint', command: 'pnpm lint', reason: 'missing tool' },
    ]);
    expect(conflictChecksNotRunOf(mr, 'test')).toHaveLength(1);
    expect(conflictChecksNotRunOf(mr, 'review')).toHaveLength(1);
    expect(conflictChecksNotRunOf(mr, 'build')).toEqual([]);
    expect(conflictChecksNotRunOf(null, 'test')).toEqual([]);
  });
});

describe('GWP-634: safe fixes and findings returned to the shift', () => {
  const autoFix = { sha: '0123456789abcdef0123456789abcdef01234567', files: ['src/a.ts'], fixes: 2 };

  it('applied: names the automatic fix commit and the returns to the shift', () => {
    const r = conflictResult('Resolved: kept both', {
      ...base,
      status: 'applied',
      sha: autoFix.sha,
      checksNotRun: [],
      autoFix,
      returnedToShift: 1,
    });
    expect(r.status).toBe('done');
    expect(r.summary).toContain(
      'Safe lint/format fixes were applied automatically in a separate commit 0123456789: 2 fixes in src/a.ts.',
    );
    expect(r.summary).toContain('Format/lint findings went back to the DevOps shift 1 time(s).');
  });

  it('set aside: the summary and the desk alert say the findings went back to the shift', () => {
    const move: ConflictMove = {
      ...base,
      status: 'set_aside',
      reason: 'the checks refused the resolution: lint: failed (exit 1)',
      refusedBy: 'check',
      quarantineRef: REF,
      checksNotRun: [],
      returnedToShift: 3,
    };
    expect(conflictResult('Resolved: kept both', move).summary).toContain(
      'Format/lint findings went back to the DevOps shift 3 time(s).',
    );
    expect(conflictSetAsideAlert(move, 'GWP-1').body).toContain(
      'Format/lint findings went back to the DevOps shift 3 time(s).',
    );
  });

  it('without them nothing is added', () => {
    const r = conflictResult('Resolved: kept both', { ...base, status: 'applied', checksNotRun: [] });
    expect(r.summary).not.toMatch(/Safe lint|went back/);
  });
});
