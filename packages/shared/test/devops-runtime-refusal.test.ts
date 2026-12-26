import { describe, expect, it } from 'vitest';
import {
  DEVOPS_REQUEST_OPEN,
  DevOpsRuntimeRefusalSchema,
  DomainEventSchema,
  isDevopsRequestTerminal,
} from '../src/index.ts';

// A DevOps request refused for the workstation's DevOps runtime is closed as failed with the refusal on the event.

const ID = '00000000-0000-4000-8000-000000000001';
const refusal = { runtime: 'opencode', what: 'a read-only scan', why: 'use Claude Code for it' };

describe('DevOpsRequestCompleted with a runtime refusal', () => {
  it('an older event without a refusal still parses', () => {
    const e = DomainEventSchema.parse({
      type: 'DevOpsRequestCompleted',
      payload: { requestId: ID, status: 'failed', summary: 'disk full' },
    });
    expect(e.type).toBe('DevOpsRequestCompleted');
    expect((e.payload as { refusal?: unknown }).refusal).toBeUndefined();
  });

  it('carries the refusal (runtime, what, why)', () => {
    const e = DomainEventSchema.parse({
      type: 'DevOpsRequestCompleted',
      payload: { requestId: ID, status: 'failed', summary: 'refused', refusal },
    });
    expect((e.payload as { refusal?: unknown }).refusal).toEqual(refusal);
  });

  it('refuses an incomplete refusal record', () => {
    expect(DevOpsRuntimeRefusalSchema.safeParse({ runtime: 'opencode', what: '', why: 'x' }).success).toBe(
      false,
    );
    expect(DevOpsRuntimeRefusalSchema.safeParse({ runtime: 'opencode', what: 'x' }).success).toBe(false);
  });

  it('a failed request reads as ended, not pending', () => {
    expect(isDevopsRequestTerminal('failed')).toBe(true);
    expect(DEVOPS_REQUEST_OPEN).not.toContain('failed');
  });
});
