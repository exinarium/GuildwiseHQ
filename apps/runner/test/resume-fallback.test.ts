import { describe, expect, it } from 'vitest';
import type { RuntimeEvent, RuntimeSession } from '../src/adapters/types.ts';
import { withResumeFallback } from '../src/chat/resume-fallback.ts';

const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

function fake(events: RuntimeEvent[], tag: string): RuntimeSession & { stops: string[] } {
  const stops: string[] = [];
  return {
    stops,
    async *events() {
      for (const e of events) yield e;
    },
    stop: async (r) => {
      stops.push(r);
    },
    usage: () => ({ ...usage, model: tag }),
    contextTokens: () => (tag === 'first' ? 1 : 2),
  };
}

async function drain(s: RuntimeSession): Promise<RuntimeEvent[]> {
  const out: RuntimeEvent[] = [];
  for await (const e of s.events()) out.push(e);
  return out;
}

const FRESH: RuntimeEvent[] = [
  { kind: 'session', runtimeSessionId: 'new' },
  { kind: 'delta', text: 'hi' },
  { kind: 'exit', code: 0 },
];

describe('withResumeFallback', () => {
  it('a resume that fails before any output is replaced once by a fresh session; the failed id is never reported', async () => {
    const whys: string[] = [];
    const second = fake(FRESH, 'second');
    const s = withResumeFallback(
      fake(
        [
          { kind: 'session', runtimeSessionId: 'old' },
          { kind: 'usage', usage },
          { kind: 'exit', code: 1, error: 'No conversation found with session ID: old' },
        ],
        'first',
      ),
      async (why) => {
        whys.push(why);
        return second;
      },
      () => false,
    );
    expect(await drain(s)).toEqual(FRESH);
    expect(whys).toEqual(['No conversation found with session ID: old']);
    expect(s.usage().model).toBe('second');
    expect(s.contextTokens?.()).toBe(2);
    await s.stop('x');
    expect(second.stops).toEqual(['x']);
  });

  it('a session that answered and then failed is passed through as it is', async () => {
    let called = false;
    const ev: RuntimeEvent[] = [
      { kind: 'session', runtimeSessionId: 'old' },
      { kind: 'delta', text: 'part' },
      { kind: 'exit', code: 1, error: 'boom' },
    ];
    const s = withResumeFallback(
      fake(ev, 'first'),
      async () => {
        called = true;
        return fake(FRESH, 'second');
      },
      () => false,
    );
    expect(await drain(s)).toEqual(ev);
    expect(called).toBe(false);
  });

  it.each([
    ['a login failure', { kind: 'exit', code: 1, authFailed: true } as RuntimeEvent, false],
    ['a usage limit', { kind: 'exit', code: 1, usageLimit: { until: 'x' } } as RuntimeEvent, false],
    ['a signal (code null)', { kind: 'exit', code: null, signal: 'SIGTERM' } as RuntimeEvent, false],
    ['a success', { kind: 'exit', code: 0 } as RuntimeEvent, false],
    ['a stopped turn', { kind: 'exit', code: 1 } as RuntimeEvent, true],
  ])('%s is not retried; held events come out in order', async (_why, exit, stopped) => {
    let called = false;
    const ev: RuntimeEvent[] = [{ kind: 'session', runtimeSessionId: 'old' }, { kind: 'usage', usage }, exit];
    const s = withResumeFallback(
      fake(ev, 'first'),
      async () => {
        called = true;
        return fake(FRESH, 'second');
      },
      () => stopped,
    );
    expect(await drain(s)).toEqual(ev);
    expect(called).toBe(false);
  });
});
