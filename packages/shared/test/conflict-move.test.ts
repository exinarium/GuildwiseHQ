import { describe, expect, it } from 'vitest';
import {
  ConflictMoveSchema,
  DESK_SUBKIND,
  DevopsDoneDataSchema,
  DomainEventSchema,
  renderShiftPrompt,
} from '../src/index.ts';
import { buildBrief } from './fixtures.ts';

// GWP-164: the runner's conflict measurement, its events and the prompt section for checks that did not run.

describe('ConflictMoveSchema', () => {
  it('defaults checksNotRun and rides on devops_done data', () => {
    const m = ConflictMoveSchema.parse({ status: 'applied', target: 'card', branch: 'b', repoPath: '/r' });
    expect(m.checksNotRun).toEqual([]);
    const d = DevopsDoneDataSchema.parse({
      summary: 'Resolved: x',
      conflictMove: {
        status: 'set_aside',
        target: 'card',
        branch: 'b',
        repoPath: '/r',
        quarantineRef: 'refs/guildwise/quarantine/s/conflict/X-1-a1',
        refusedBy: 'check',
      },
    });
    expect(d.conflictMove?.quarantineRef).toBe('refs/guildwise/quarantine/s/conflict/X-1-a1');
  });

  it('rejects an unknown status', () => {
    expect(
      ConflictMoveSchema.safeParse({ status: 'resolved', target: 'card', branch: 'b', repoPath: '/r' })
        .success,
    ).toBe(false);
  });

  it('has a desk subkind for a set-aside resolution', () => {
    expect(DESK_SUBKIND.conflictSetAside).toBe('conflict_set_aside');
  });

  it('DevOpsRequestCompleted carries the measurement', () => {
    const e = DomainEventSchema.parse({
      type: 'DevOpsRequestCompleted',
      payload: {
        requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a2',
        status: 'failed',
        summary: 'Set aside: ...',
        conflictMove: { status: 'set_aside', target: 'working', branch: 'main', repoPath: '/r' },
      },
    }) as { payload: { conflictMove?: { status: string } } };
    expect(e.payload.conflictMove?.status).toBe('set_aside');
  });
});

describe('prompt: checks that did not run after the conflict resolution', () => {
  it('lists each check with its command and reason', () => {
    const brief = {
      ...buildBrief(),
      conflictChecksNotRun: [{ name: 'typecheck', command: 'pnpm typecheck', reason: 'missing tool: tsc' }],
    };
    const p = renderShiftPrompt(brief);
    expect(p).toContain('## Checks that did not run after the conflict resolution');
    expect(p).toContain('- `pnpm typecheck` (typecheck): missing tool: tsc');
  });

  it('is absent without such checks', () => {
    expect(renderShiftPrompt(buildBrief())).not.toContain(
      'Checks that did not run after the conflict resolution',
    );
  });
});
