import { type AgentDto, DEFAULT_CEO_NAME, type HrAgent, type ShiftDto, withCeoName } from '@aom/shared';
import {
  COMPUTER_OFFLINE,
  FREE,
  NEEDS_COMPUTER,
  PAUSED,
  PAUSED_BY_ADA,
  PLANNING,
  VERBS,
  WORKING,
  waitingFor,
  waitingOnYou,
  workingOn,
} from './words.ts';

export type ActivityKind = 'working' | 'waiting' | 'failed' | 'stopped' | 'idle';
export interface Activity {
  kind: ActivityKind;
  text: string;
}

/** "4 min", "1 h 12 min". */
export function elapsedShort(startedAt: string, now: Date): string {
  const min = Math.max(0, Math.floor((now.getTime() - new Date(startedAt).getTime()) / 60_000));
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** What an agent is doing right now, first match wins (GW2-01-SPEC section 4.2). Pure: the clock is passed in. */
export function activityOf(input: {
  agent: AgentDto;
  blockedOn: HrAgent['blockedOn'];
  shift: Pick<ShiftDto, 'cardRef' | 'startedAt' | 'status'> | undefined;
  now: Date;
  /** The CEO's configured name, for "Paused by Ada". */
  ceoName?: string;
}): Activity {
  const { agent, blockedOn, shift, now, ceoName = DEFAULT_CEO_NAME } = input;
  if (agent.status === 'needs_rehome') return { kind: 'failed', text: NEEDS_COMPUTER };
  if (agent.workstationState === 'offline' || agent.workstationState === 'unpaired')
    return { kind: 'failed', text: COMPUTER_OFFLINE };
  if (agent.pausedAt)
    return { kind: 'stopped', text: agent.pausedByCeo ? withCeoName(PAUSED_BY_ADA, ceoName) : PAUSED };
  const blocked = blockedOn[0];
  if (blocked) return { kind: 'waiting', text: waitingOnYou(blocked.ref) };
  if (shift && (shift.status === 'running' || shift.status === 'starting')) {
    const time = elapsedShort(shift.startedAt, now);
    if (agent.roleKey === 'ceo') return { kind: 'working', text: PLANNING };
    if (agent.isDevops || !shift.cardRef) return { kind: 'working', text: `${WORKING} · ${time}` };
    const verb = VERBS[agent.roleKey];
    return {
      kind: 'working',
      text: `${verb ? `${verb} ${shift.cardRef}` : workingOn(shift.cardRef)} · ${time}`,
    };
  }
  const claim = agent.activeCards[0];
  if (claim) return { kind: 'waiting', text: waitingFor(claim.ref) };
  return { kind: 'idle', text: FREE };
}
