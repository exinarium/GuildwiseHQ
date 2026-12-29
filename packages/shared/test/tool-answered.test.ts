import { describe, expect, it } from 'vitest';
import {
  RUNNER_ACKED_TYPES,
  RunnerToServerSchema,
  TOOL_ANSWER_FEATURE,
  ToolAnsweredSchema,
} from '../src/index.ts';

const envelope = (extra: Record<string, unknown>) => ({
  v: 1,
  id: 'x1',
  ts: new Date().toISOString(),
  type: 'tool.answered',
  ...extra,
});
const requestId = '0b6f1e52-4c3a-4f0e-9c1d-2b7a8e6d5f41';

describe('tool.answered', () => {
  it('carries the request, the decision and how it was given, and is acked', () => {
    const m = envelope({ requestId, decision: 'approved', how: 'passkey' });
    expect(ToolAnsweredSchema.safeParse(m).success).toBe(true);
    expect(RunnerToServerSchema.safeParse(m).success).toBe(true);
    expect(RUNNER_ACKED_TYPES.has('tool.answered')).toBe(true);
    expect(TOOL_ANSWER_FEATURE).toBe('tool-answer:1');
  });

  it('rejects an unknown decision, an unknown way and extra fields', () => {
    expect(
      ToolAnsweredSchema.safeParse(envelope({ requestId, decision: 'maybe', how: 'local' })).success,
    ).toBe(false);
    expect(
      ToolAnsweredSchema.safeParse(envelope({ requestId, decision: 'refused', how: 'phone' })).success,
    ).toBe(false);
    expect(
      ToolAnsweredSchema.safeParse(envelope({ requestId, decision: 'refused', how: 'local', toolId: 'go' }))
        .success,
    ).toBe(false);
    expect(
      ToolAnsweredSchema.safeParse(envelope({ requestId: 'x', decision: 'refused', how: 'local' })).success,
    ).toBe(false);
  });
});
