import type { RuntimeInfo } from '../protocol/runner.ts';
import type { AiSeats } from './index.ts';

/**
 * Whether the AI plan of the organization can carry more agents (GW2-01-SPEC section 5.8). Derived from what the user's
 * computers already report; nothing is stored and no model is asked.
 */
export type TeamCapacity =
  | { state: 'waiting' }
  /** No usable AI sign-in on the user's computers. */
  | { state: 'none' }
  /** Signed in, but the plan cannot be sized. */
  | { state: 'unknown'; agents: number }
  /** Every account the team uses is at its limit. */
  | { state: 'limited'; agents: number; seats: number | null; until: string | null }
  | {
      state: 'known';
      agents: number;
      seats: number;
      busy: number;
      label: string;
      /** Some, not all, accounts are out: the earliest reset among them. */
      partialUntil: string | null;
    };

interface Acct {
  limited: boolean;
  until: string | null;
}

function outAt(usage: string | undefined, until: string | undefined, now: Date): Acct {
  const future = !!until && new Date(until).getTime() > now.getTime();
  // A limit with no reset time is out until the computer says otherwise.
  const limited = usage === 'limited' && (until === undefined || future);
  return { limited, until: limited && until ? until : null };
}

function accountsOf(rt: RuntimeInfo, now: Date): Acct[] {
  if (rt.id === 'claude-code' && rt.accounts) {
    return rt.accounts.filter((a) => a.login === 'ok').map((a) => outAt(a.usage, a.limitedUntil, now));
  }
  if (!rt.available) return [];
  return [outAt(rt.usage, rt.limitedUntil, now)];
}

const earliest = (list: Array<string | null>): string | null => {
  const times = list
    .filter((t): t is string => !!t)
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
  return times[0] ?? null;
};

export function teamCapacity(input: {
  seats: AiSeats;
  workstations: ReadonlyArray<{ id: string; status: string; runtimes: RuntimeInfo[] }>;
  /** Active agents of the organization: Ada left out, DevOps counted. */
  agents: ReadonlyArray<{ workstationId: string | null; runtime: string }>;
  /** Running shifts (starting or running) of those agents. */
  runningShifts: number;
  now: Date;
}): TeamCapacity {
  const { seats, workstations, agents, runningShifts, now } = input;
  if (seats.state === 'waiting') return { state: 'waiting' };
  if (seats.state === 'none') return { state: 'none' };
  const count = agents.length;

  // Limits count only for the computers that host the team and the runtimes it uses; with no agent yet, every account.
  const used = new Set(agents.map((a) => `${a.workstationId}|${a.runtime}`));
  const accts: Acct[] = [];
  for (const w of workstations) {
    if (w.status !== 'active') continue;
    for (const rt of w.runtimes) {
      if (agents.length > 0 && !used.has(`${w.id}|${rt.id}`)) continue;
      accts.push(...accountsOf(rt, now));
    }
  }
  const out = accts.filter((a) => a.limited);
  const seatCount = seats.state === 'known' ? seats.seats : null;
  if (accts.length > 0 && out.length === accts.length) {
    return { state: 'limited', agents: count, seats: seatCount, until: earliest(out.map((a) => a.until)) };
  }
  if (seats.state === 'unknown') return { state: 'unknown', agents: count };
  return {
    state: 'known',
    agents: count,
    seats: seats.seats,
    busy: Math.min(runningShifts, seats.seats),
    label: seats.label,
    partialUntil: out.length > 0 ? earliest(out.map((a) => a.until)) : null,
  };
}
