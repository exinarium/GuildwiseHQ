import {
  type OrgHealthCheckResponse,
  OrgHealthCheckResponseSchema,
  type OrgHealthResponse,
  OrgHealthResponseSchema,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  answered,
  askedBy,
  CHECK_ANSWER_TIMEOUT_MS,
  CHECK_POLL_MS,
  markSeen,
  requestKey,
} from '../../components/health/checkRun.ts';
import { get, post } from '../client.ts';

/**
 * Settings "Is everything working?": every computer of the organization and the checks it last reported. `waiting`: a
 * page waits for an answer to "Check again", so it reads every `CHECK_POLL_MS` (new reports normally arrive by the
 * `preflight.changed` push; the poll is the fallback). Else every 10 s while a computer is checking, else every minute.
 */
export function useOrgHealth({ waiting = false }: { waiting?: boolean } = {}) {
  return useQuery({
    queryKey: ['org-health'],
    queryFn: () => get('/org/health', OrgHealthResponseSchema),
    refetchInterval: (q) =>
      waiting
        ? CHECK_POLL_MS
        : q.state.data?.computers?.some((c) => c.check.state === 'checking')
          ? 10_000
          : 60_000,
    refetchIntervalInBackground: false,
  });
}

/** "Check again": the connected computers run their checks now (one request a minute per computer). */
export function useCheckAgain() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (): Promise<OrgHealthCheckResponse> =>
      post('/org/health/check', {}, OrgHealthCheckResponseSchema),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['org-health'] }),
  });
}

/** One "Check again" run as the page shows it. `no_answer` keeps watching: a late answer still makes it `answered`. */
export type CheckRun =
  | { status: 'idle' }
  | { status: 'checking'; startedAt: number; asked?: string[] }
  | { status: 'answered' }
  | { status: 'no_answer'; asked: string[] }
  | { status: 'none' }
  | { status: 'failed'; error: unknown };

/**
 * "Check again" that waits for the answer: `checking` from the click until every computer it asked has sent the report
 * that answers this request (`answered`), `no_answer` after `CHECK_ANSWER_TIMEOUT_MS`, `none` when no computer could be
 * asked, `failed` when the request failed. A click while it checks is ignored. Returns the health query it reads too.
 */
export function useCheckAgainRun() {
  const qc = useQueryClient();
  const [run, setRun] = useState<CheckRun>({ status: 'idle' });
  const health = useOrgHealth({ waiting: run.status === 'checking' });
  const current = useRef(run);
  const seq = useRef(0);
  const update = useCallback((next: CheckRun) => {
    current.current = next;
    setRun(next);
  }, []);

  useEffect(
    () => () => {
      seq.current++;
    },
    [],
  );

  const start = useCallback(async () => {
    if (current.current.status === 'checking') return;
    const token = ++seq.current;
    const data = qc.getQueryData<OrgHealthResponse>(['org-health']);
    if (data && !data.computers.some((c) => c.connected)) {
      update({ status: 'none' });
      return;
    }
    const before = new Map((data?.computers ?? []).map((c) => [c.id, requestKey(c)]));
    const startedAt = Date.now();
    update({ status: 'checking', startedAt });
    try {
      const r = await post('/org/health/check', {}, OrgHealthCheckResponseSchema);
      if (token !== seq.current) return;
      if (r.requested + r.skipped === 0) {
        update({ status: 'none' });
        return;
      }
      await qc.refetchQueries({ queryKey: ['org-health'] });
      if (token !== seq.current) return;
      const after = qc.getQueryData<OrgHealthResponse>(['org-health'])?.computers ?? [];
      const asked = askedBy(before, after);
      for (const c of asked) markSeen(c, startedAt);
      // read again after the awaits (the time-out may have ended the wait meanwhile)
      const now = current.current as CheckRun;
      if (asked.every(answered)) update({ status: 'answered' });
      else if (now.status === 'checking') update({ ...now, asked: asked.map((c) => c.id) });
      else if (now.status === 'no_answer') update({ status: 'no_answer', asked: asked.map((c) => c.id) });
    } catch (error) {
      if (token === seq.current) update({ status: 'failed', error });
    }
  }, [qc, update]);

  // the time-out: still checking after CHECK_ANSWER_TIMEOUT_MS from the click
  const startedAt = run.status === 'checking' ? run.startedAt : undefined;
  useEffect(() => {
    if (startedAt === undefined) return;
    const t = setTimeout(
      () => {
        const now = current.current;
        if (now.status === 'checking' && now.startedAt === startedAt)
          update({ status: 'no_answer', asked: now.asked ?? [] });
      },
      Math.max(0, startedAt + CHECK_ANSWER_TIMEOUT_MS - Date.now()),
    );
    return () => clearTimeout(t);
  }, [startedAt, update]);

  // every new report while waiting (pushed by preflight.changed or polled): done once every asked computer answered
  const computers = health.data?.computers;
  useEffect(() => {
    const now = current.current;
    if (!computers || (now.status !== 'checking' && now.status !== 'no_answer') || !now.asked) return;
    const asked = now.asked.map((id) => computers.find((c) => c.id === id)).filter((c) => c !== undefined);
    if (asked.every(answered)) update({ status: 'answered' });
    else if (now.status === 'checking' && asked.some((c) => c.check.state === 'timed_out'))
      update({ status: 'no_answer', asked: now.asked });
  }, [computers, update]);

  return { run, start, health };
}
