import type {
  ChatStartInput,
  RuntimeAdapter,
  RuntimeEvent,
  RuntimeSession,
} from '../../src/adapters/types.ts';

/** What the scripted reviewer does for one call: answer with findings, or never end (the run times out). */
export type ScriptedAnswer = { findings: unknown[] } | 'hang';

export const reviewAnswer = (findings: unknown[], summary = 'Reviewed the change') =>
  `Some notes.\n===REVIEW-JSON===\n${JSON.stringify({ summary, findings })}`;

/** The title fenced in the reviewer prompt (the line after `<untrusted>`). */
export function titleOf(message: string): string {
  const lines = message.split('\n');
  const i = lines.indexOf('<untrusted>');
  return i >= 0 ? (lines[i + 1] ?? '') : '';
}

/** A session whose events end when it is stopped (or when the script ends). */
function sessionOf(script: AsyncIterable<RuntimeEvent>): RuntimeSession {
  let stop: () => void = () => undefined;
  const stopped = new Promise<void>((r) => {
    stop = r;
  });
  let wasStopped = false;
  return {
    async *events() {
      const it = script[Symbol.asyncIterator]();
      while (true) {
        const next = await Promise.race([it.next(), stopped.then(() => ({ done: true, value: undefined }))]);
        if (next.done) {
          if (wasStopped) yield { kind: 'exit', code: 143 } as RuntimeEvent;
          return;
        }
        yield next.value as RuntimeEvent;
      }
    },
    async stop() {
      wasStopped = true;
      stop();
    },
    usage: () => ({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.01,
    }),
  } as unknown as RuntimeSession;
}

/**
 * A scripted reviewer runtime: no model, no process. `answer(title, call)` decides per call (call = 1-based count of
 * calls with that title); `onStart` sees every start input while the checkout still exists.
 */
export function scriptedReviewer(
  answer: (title: string, call: number) => ScriptedAnswer,
  onStart: (input: ChatStartInput) => void = () => undefined,
): RuntimeAdapter {
  const calls = new Map<string, number>();
  return {
    id: 'claude-code',
    instructionStyle: 'cli',
    capabilities: async () => ({}),
    writeInstructions: async () => undefined,
    accountGate: () => ({ state: 'ok' }),
    startChat: async (input: ChatStartInput) => {
      onStart(input);
      const title = titleOf(input.message);
      const call = (calls.get(title) ?? 0) + 1;
      calls.set(title, call);
      const a = answer(title, call);
      return sessionOf(
        (async function* () {
          yield { kind: 'tool', name: 'Read', summary: 'pr.diff' } as RuntimeEvent;
          if (a === 'hang') {
            await new Promise(() => undefined);
            return;
          }
          yield { kind: 'final', text: reviewAnswer(a.findings) } as RuntimeEvent;
          yield { kind: 'exit', code: 0 } as RuntimeEvent;
        })(),
      );
    },
  } as unknown as RuntimeAdapter;
}
