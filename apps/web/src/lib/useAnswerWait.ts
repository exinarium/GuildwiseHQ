import { NO_ANSWER_AFTER_MS } from '@aom/shared';
import { useCallback, useEffect, useRef, useState } from 'react';

/** How long the web waits for a computer's answer before it says it has not answered yet (the server counts the same). */
export const CHECK_ANSWER_TIMEOUT_MS = NO_ANSWER_AFTER_MS;
/** How often an open page reads what carries the answer while it waits. */
export const CHECK_POLL_MS = 2_000;

/**
 * True once `key` has stayed the same non-null value for `ms` (browser clock). A new key (another phase, a retry
 * counter) starts a new wait; null stops waiting. For flows whose phases come from the server (sign-in sessions).
 */
export function useWaitTimeout(key: string | null, ms = CHECK_ANSWER_TIMEOUT_MS): boolean {
  const [late, setLate] = useState<string | null>(null);
  useEffect(() => {
    if (key === null) return;
    const t = setTimeout(() => setLate(key), ms);
    return () => clearTimeout(t);
  }, [key, ms]);
  return key !== null && late === key;
}

export type WaitPhase = 'idle' | 'waiting' | 'answered' | 'no_answer';

export interface AnswerWait {
  phase: WaitPhase;
  /** Starts a wait; ignored while one is waiting (no second request). Takes the current `stamp` as the one before. */
  start(): void;
  /** The request failed: back to idle (the caller shows the error). */
  cancel(): void;
}

/**
 * A wait the user started with a click. The answer is either a report stamp that changed since start() (`stamp`, a
 * server or runner time string compared with !==, never ordered) or an end state of the request this wait owns
 * (`done`; the caller clears its old request id in the same click that calls start()). After CHECK_ANSWER_TIMEOUT_MS it
 * turns 'no_answer' but keeps watching: a late answer still turns it 'answered'. `poll` runs every CHECK_POLL_MS while
 * waiting and the page is visible. `timeoutMs` replaces the shared time-out for a wait that is known to take longer
 * (installing software on a server).
 */
export function useAnswerWait(opts: {
  stamp?: string | null;
  done?: boolean;
  poll?: () => void;
  timeoutMs?: number;
}): AnswerWait {
  const [phase, setPhase] = useState<WaitPhase>('idle');
  const [run, setRun] = useState(0);
  const stampRef = useRef(opts.stamp);
  stampRef.current = opts.stamp;
  const beforeRef = useRef<string | null | undefined>(undefined);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const pollRef = useRef(opts.poll);
  pollRef.current = opts.poll;

  const late = useWaitTimeout(
    phase === 'waiting' ? `run:${run}` : null,
    opts.timeoutMs ?? CHECK_ANSWER_TIMEOUT_MS,
  );
  useEffect(() => {
    if (late) setPhase((p) => (p === 'waiting' ? 'no_answer' : p));
  }, [late]);

  const watching = phase === 'waiting' || phase === 'no_answer';
  const byStamp = opts.stamp !== undefined && opts.stamp !== beforeRef.current;
  const isAnswered = watching && (byStamp || opts.done === true);
  useEffect(() => {
    if (isAnswered) setPhase('answered');
  }, [isAnswered]);

  useEffect(() => {
    if (phase !== 'waiting') return;
    const t = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      pollRef.current?.();
    }, CHECK_POLL_MS);
    return () => clearInterval(t);
  }, [phase]);

  const start = useCallback(() => {
    if (phaseRef.current === 'waiting') return;
    beforeRef.current = stampRef.current;
    phaseRef.current = 'waiting';
    setRun((n) => n + 1);
    setPhase('waiting');
  }, []);
  const cancel = useCallback(() => {
    phaseRef.current = 'idle';
    setPhase('idle');
  }, []);

  return { phase: isAnswered ? 'answered' : phase, start, cancel };
}
