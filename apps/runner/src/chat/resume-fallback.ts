import type { RuntimeEvent, RuntimeSession } from '../adapters/types.ts';

/** Events that show the model answered: after one of them a failure is the turn's own, not the resume's. */
const OUTPUT: ReadonlySet<RuntimeEvent['kind']> = new Set([
  'delta',
  'textstart',
  'thinking',
  'tool',
  'toolresult',
  'final',
]);

type ExitEvent = Extract<RuntimeEvent, { kind: 'exit' }>;

/** A resumed session that ended this way failed to resume (not a stop, not a login or usage limit). */
function resumeFailed(ev: ExitEvent, stopped: boolean): boolean {
  return ev.code !== 0 && ev.code !== null && !ev.authFailed && !ev.usageLimit && !stopped;
}

/**
 * A resumed session that fails before it says anything (an unknown session id, an unreadable transcript, a backend that
 * rejects the resume) is replaced once by a fresh one: `fresh(why)` starts it. Until the first output event, the resumed
 * session's other events (`session`, `usage`, `progress`) are held back, so a failed attempt's session id is never reported.
 * A stopped turn (`stopped()`) or an exit for the login or the usage limit is passed through as it is.
 */
export function withResumeFallback(
  first: RuntimeSession,
  fresh: (why: string) => Promise<RuntimeSession>,
  stopped: () => boolean,
): RuntimeSession {
  let current = first;
  async function* events(): AsyncGenerator<RuntimeEvent> {
    const held: RuntimeEvent[] = [];
    let output = false;
    for await (const ev of first.events()) {
      if (output) {
        yield ev;
        continue;
      }
      if (ev.kind === 'exit') {
        if (resumeFailed(ev, stopped())) {
          current = await fresh(ev.error ?? `exit code ${ev.code}`);
          if (stopped()) void current.stop('chat.cancelled');
          yield* current.events();
          return;
        }
        yield* held.splice(0);
        yield ev;
        continue;
      }
      if (OUTPUT.has(ev.kind)) {
        output = true;
        yield* held.splice(0);
        yield ev;
        continue;
      }
      held.push(ev);
    }
    yield* held;
  }
  const session: RuntimeSession = {
    events,
    stop: (reason) => current.stop(reason),
    usage: () => current.usage(),
  };
  if (first.contextTokens) session.contextTokens = () => current.contextTokens?.() ?? 0;
  if (first.killTools) session.killTools = () => current.killTools?.() ?? Promise.resolve(0);
  if (first.lastActivityAt) session.lastActivityAt = () => current.lastActivityAt?.() ?? Date.now();
  if (first.nativeSubagentUsage) session.nativeSubagentUsage = () => current.nativeSubagentUsage?.() ?? [];
  return session;
}
