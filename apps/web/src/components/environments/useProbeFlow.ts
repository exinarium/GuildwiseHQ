import type { ProbeRequest, SetupProbeDto, SetupWorkstationDto } from '@aom/shared';
import { useRef, useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { useProbe } from '../../api/queries/deploy-setup.ts';
import { useWaitTimeout } from '../../lib/useAnswerWait.ts';

/** How a look ends: an answer, the computer is not connected, or it gave no answer within the limit. */
export type ProbePhase = 'idle' | 'waiting' | 'answered' | 'not_connected' | 'no_answer';

/** The look was refused because the computer is offline. */
const isNotConnected = (e: unknown) => e instanceof ApiError && e.code === 'workstation_offline';

type ProbeAsk = ProbeRequest & { workstationId: string };

/**
 * Asks for a look (`deploy.probe`) and says when the answer that came back is a new one: the probe is a durable command, the
 * answer arrives in the setup state a moment later. `result` is the fresh answer for the last question asked. The wait
 * ends in one of three ways: an answer (`answered`), the computer is not connected (`not_connected`: the ask was refused
 * or the computer dropped), or nothing came back within the shared limit (`no_answer`). An answer always wins, so a late
 * one replaces the notice. `retry()` asks the last question again with a new limit.
 */
export function useProbeFlow(
  projectId: string,
  probes: SetupProbeDto[],
  workstations: SetupWorkstationDto[],
) {
  const probe = useProbe(projectId);
  const seq = useRef(0);
  const last = useRef<ProbeAsk | null>(null);
  const [asked, setAsked] = useState<{
    n: number;
    at: string;
    scope: string;
    workstationId: string;
    host: string | null;
    before: string | null;
    refused: boolean;
  } | null>(null);
  const find = (scope: string, workstationId: string, host: string | null) =>
    probes.find((p) => p.scope === scope && p.workstationId === workstationId && (p.host ?? null) === host);
  const ask = (req: ProbeAsk) => {
    const host = req.scope === 'ssh_target' ? (req.host ?? null) : null;
    const n = ++seq.current;
    last.current = req;
    setAsked({
      n,
      at: new Date().toISOString(),
      scope: req.scope,
      workstationId: req.workstationId,
      host,
      before: find(req.scope, req.workstationId, host)?.id ?? null,
      refused: false,
    });
    probe.mutate(req, {
      // only the newest ask may change the state; an offline refusal is an outcome, any other error ends the wait as before
      onError: (e) => setAsked((a) => (a?.n !== n ? a : isNotConnected(e) ? { ...a, refused: true } : null)),
    });
  };
  const retry = () => {
    if (last.current) ask(last.current);
  };

  const current = asked ? find(asked.scope, asked.workstationId, asked.host) : undefined;
  const fresh = !!asked && !!current && current.id !== asked.before;
  const computer = asked ? workstations.find((w) => w.id === asked.workstationId) : undefined;
  const notConnected = !!asked && !fresh && (asked.refused || computer?.connected === false);
  // the limit counts from the ask; a new ask (n) starts a new one
  const late = useWaitTimeout(asked && !fresh ? `probe:${asked.n}` : null);
  const phase: ProbePhase = !asked
    ? 'idle'
    : fresh
      ? 'answered'
      : notConnected
        ? 'not_connected'
        : late
          ? 'no_answer'
          : 'waiting';
  return {
    ask,
    retry,
    phase,
    loading: phase === 'waiting',
    computer: computer ?? null,
    computerName: computer?.name ?? null,
    // the notice says it; no second "is offline" box
    error: asked?.refused ? null : probe.error,
    result: fresh ? current : undefined,
    asked,
  };
}

export type ProbeFlow = ReturnType<typeof useProbeFlow>;
