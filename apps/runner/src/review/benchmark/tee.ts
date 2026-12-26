import type { ChatStartInput, RuntimeAdapter, RuntimeEvent, RuntimeSession } from '../../adapters/types.ts';

/** What one review session was given and what it produced, exactly as it passed through. */
export interface Capture {
  start: Omit<ChatStartInput, 'env' | 'reviewRun' | 'sandbox'> & { sandbox?: unknown };
  events: RuntimeEvent[];
}

/** The text the production parser reads: the same rule as readSession (final text, else the streamed deltas). */
export function rawTextOf(events: readonly RuntimeEvent[]): string {
  let streamed = '';
  let final: string | undefined;
  for (const ev of events) {
    if (ev.kind === 'delta') streamed += ev.text;
    else if (ev.kind === 'final') final = ev.text;
  }
  return final ?? streamed;
}

/**
 * A pass-through adapter: every member is the real adapter's; `startChat` records its input and every event of the
 * session while handing them on unchanged (nothing added, dropped or reordered), so behaviour stays identical.
 */
export function teeAdapter(real: RuntimeAdapter): {
  adapter: RuntimeAdapter;
  take(chatId: string): Capture | undefined;
} {
  const captures = new Map<string, Capture>();
  const startChat = real.startChat?.bind(real);
  const adapter = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'startChat' && startChat) {
        return async (input: ChatStartInput): Promise<RuntimeSession> => {
          const { env: _env, reviewRun: _run, sandbox, ...rest } = input;
          const capture: Capture = { start: { ...rest, sandbox: { ...sandbox } }, events: [] };
          captures.set(input.chatId, capture);
          const session = await startChat(input);
          return new Proxy(session, {
            get(s, p, r) {
              if (p === 'events')
                return () =>
                  (async function* () {
                    for await (const ev of s.events()) {
                      capture.events.push(ev);
                      yield ev;
                    }
                  })();
              const v = Reflect.get(s, p, r);
              return typeof v === 'function' ? v.bind(s) : v;
            },
          });
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return {
    adapter,
    take(chatId) {
      const c = captures.get(chatId);
      captures.delete(chatId);
      return c;
    },
  };
}
