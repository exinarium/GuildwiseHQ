import type { CeoActionName } from './ipc.ts';
import { type CeoPolicy, HARD_NEVER, OWNER_RESERVED_KEYS, type OwnerReservedKey } from './policy.ts';

/**
 * Delegation: who does an owner's request. Ada picks the route; the server records it, follows its target to the end,
 * posts the one-line route and result into her thread, and bounds the number of re-routes. Pure helpers only.
 */
export const DELEGATION_ROUTES = ['self', 'devops', 'consult', 'card', 'repair', 'owner'] as const;
export type DelegationRoute = (typeof DELEGATION_ROUTES)[number];

export const DELEGATION_STATUS = [
  'active',
  'done',
  'failed',
  'no_answer',
  'timed_out',
  'cancelled',
  'waiting_owner',
] as const;
export type DelegationStatus = (typeof DELEGATION_STATUS)[number];

/** The ends that count as a failed route: Ada picks another one (or the server reports to the owner at the limit). */
export const DELEGATION_FAILED: readonly DelegationStatus[] = ['failed', 'no_answer', 'timed_out'];
export const isDelegationFailed = (s: string): boolean =>
  (DELEGATION_FAILED as readonly string[]).includes(s);

export const DELEGATION = {
  deadlineMinutes: { devops: 180, consultGrace: 10, consultDefault: 60, repair: 15 },
  /** A failed route with no next route after this long wakes Ada again (once). */
  stallMinutes: 30,
  lineMaxChars: 200,
  resultMaxChars: 2000,
} as const;

/** Owner-only matters: what `--route owner` must name. */
export const OWNER_MATTER_KINDS = ['approval', 'budget', 'rights', 'product'] as const;
export type OwnerMatterKind = (typeof OWNER_MATTER_KINDS)[number];

/** The mechanical fixes Ada may use as a `repair` route. Hires, models, policy, orders and deploys never are. */
export const REPAIR_ACTIONS: readonly CeoActionName[] = [
  'release',
  'release-backoff',
  'reassign',
  'move',
  'raise-model',
  'stop-shift',
  'kill-tools',
  'resume-agent',
  'move-agents-off',
  'ci-fix-card',
  'pin-bump',
  'specify',
];
export const isRepairAction = (a: string): boolean => (REPAIR_ACTIONS as readonly string[]).includes(a);

export interface RouteSuggestion {
  route: DelegationRoute;
  who?: string;
  why: string;
}

export interface DelegationFacts {
  devopsReachable: boolean;
  consultAvailable: boolean;
  inWake: boolean;
  tried: readonly { route: DelegationRoute; status: DelegationStatus }[];
}

const ENV_WORDS =
  /\b(slow|down|install|docker|container|disk|memory|cpu|test site|environment|server|deploy|port|certificate|offline|crash(?:es|ed)?|timeout|unreachable)\b/i;
const DESIGN_WORDS =
  /\b(affect|affects|impact|design|architecture|what would|which files|how does .{1,80} work)\b/i;
const BOARD_WORDS =
  /\b(stuck card|stuck|re-?queue|stop (?:the )?shift|paused|agent paused|offline workstation|not moving|hangs?)\b/i;
const WORK_WORDS = /\b(add|build|feature|bug|fix|implement|change|ticket|[A-Z]{2,10}-\d+)\b/;
const ORG_QUESTION = /^\s*(how many|who|when|what is|what's|status|cost|how much|which)\b/i;

/**
 * Advisory only: the routes that fit a request, best first, each with a reason. The server never refuses Ada's choice
 * for disagreeing with it; it is a hint in her brief and in `delegate --dry-run`.
 */
export function suggestRoutes(text: string, facts: DelegationFacts): RouteSuggestion[] {
  const out: RouteSuggestion[] = [];
  const add = (s: RouteSuggestion): void => {
    if (!out.some((o) => o.route === s.route)) out.push(s);
  };
  const failed = (r: DelegationRoute): boolean =>
    facts.tried.some((t) => t.route === r && isDelegationFailed(t.status));
  const devopsFailed = failed('devops');
  const env = ENV_WORDS.test(text);
  const design = DESIGN_WORDS.test(text);
  const board = BOARD_WORDS.test(text);
  if (ORG_QUESTION.test(text) && !env && !board)
    add({ route: 'self', why: 'a question about the organisation you can answer from the board' });
  if (env) {
    if (facts.devopsReachable)
      add({
        route: 'devops',
        who: 'DevOps',
        why: 'an environment matter: DevOps checks the host and containers',
      });
    if (facts.consultAvailable)
      add({ route: 'consult', who: 'a DevOps or architect agent', why: 'advice on the cause before acting' });
    if (devopsFailed || !facts.devopsReachable)
      add({ route: 'repair', why: 'DevOps could not do it: a mechanical fix of your own' });
  }
  if (board) {
    add({ route: 'repair', why: 'board mechanics: a fix you can make yourself' });
    if (facts.consultAvailable) add({ route: 'consult', why: 'ask the agent who knows the card' });
  }
  if (design) {
    if (facts.consultAvailable)
      add({
        route: 'consult',
        who: 'an architect',
        why: 'a design or impact question: the architect reads the code',
      });
    add({ route: 'card', who: 'the BA', why: 'an investigation card when the question needs real work' });
  }
  if (WORK_WORDS.test(text))
    add({ route: 'card', who: 'the BA', why: 'work on the product goes on the board' });
  if (!out.length) {
    add({ route: 'self', why: 'nothing points elsewhere: answer it yourself' });
    add({ route: 'card', who: 'the BA', why: 'when it needs work, a card' });
  }
  // Inside a wake `self` is an answer only, never tool work: keep it, but behind the routes that act.
  const ranked = facts.inWake
    ? [...out.filter((o) => o.route !== 'self'), ...out.filter((o) => o.route === 'self')]
    : out;
  // Routes that already failed go last.
  return [...ranked.filter((o) => !failed(o.route)), ...ranked.filter((o) => failed(o.route))];
}

/**
 * Null when `--route owner` names a matter that really is the owner's; otherwise the refusal. A reserved key the policy
 * delegates to Ada is hers to decide.
 */
export function ownerMatterProblem(
  matter: { kind?: string | undefined; key?: string | undefined } | undefined,
  policy: Pick<CeoPolicy, 'delegated'>,
): string | null {
  const kinds = OWNER_MATTER_KINDS.join(', ');
  if (!matter?.kind || !(OWNER_MATTER_KINDS as readonly string[]).includes(matter.kind))
    return `name the owner's matter (--matter ${OWNER_MATTER_KINDS.join('|')}); anything else you route yourself`;
  if (matter.kind === 'product') return null;
  if (!matter.key)
    return `a ${matter.kind} question names the reserved key or class it is about (--key); only ${kinds} matters the owner holds go to them`;
  if ((HARD_NEVER as readonly string[]).includes(matter.key)) return null;
  if (!(OWNER_RESERVED_KEYS as readonly string[]).includes(matter.key))
    return `'${matter.key}' is not reserved to the owner: decide it yourself or route it to a colleague`;
  if ((policy.delegated ?? []).includes(matter.key as OwnerReservedKey))
    return `the owner delegated '${matter.key}' to you: you hold this, decide it`;
  return null;
}

/** Re-routes still allowed: attempts after the first that are not owner questions count against the limit. */
export function reroutesLeft(attempts: readonly { route: DelegationRoute }[], limit: number): number {
  const counted = attempts.filter((a) => a.route !== 'owner').length;
  if (counted === 0) return limit + 1;
  return Math.max(0, limit - (counted - 1));
}

const oneLine = (s: string, max: number = DELEGATION.lineMaxChars): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};

const STATUS_WORD: Record<DelegationStatus, string> = {
  active: 'working',
  done: 'done',
  failed: 'failed',
  no_answer: 'no answer',
  timed_out: 'timed out',
  cancelled: 'cancelled',
  waiting_owner: 'needs you',
};
export const delegationStatusWord = (s: DelegationStatus): string => STATUS_WORD[s];

const routeWho = (route: DelegationRoute, who: string): string =>
  route === 'self' ? 'I do it myself' : route === 'owner' ? 'This needs you' : who;

/** The one line the owner reads when a route starts: who does it and why (at most 200 characters, no newline). */
export function routeLine(d: {
  route: DelegationRoute;
  who: string;
  why: string;
  attempt: number;
  maxAttempts?: number | undefined;
  previous?: { route: DelegationRoute; who?: string | undefined; status: DelegationStatus } | undefined;
}): string {
  if (d.route === 'owner') return oneLine(`? This needs you (${d.who}): ${d.why}`);
  const target = `${routeWho(d.route, d.who)}: ${d.why}`;
  if (!d.previous) return oneLine(`→ ${target}`);
  const of = d.maxAttempts ? ` Attempt ${d.attempt} of ${d.maxAttempts}.` : ` Attempt ${d.attempt}.`;
  const prev = `${d.previous.who ?? d.previous.route} ended (${STATUS_WORD[d.previous.status]}).`;
  const suffix = of;
  const body = `↻ ${prev} Next: ${target}`;
  return oneLine(body, DELEGATION.lineMaxChars - suffix.length) + suffix;
}

/** The one line posted when a route ends; server words only (outside text never goes in the line). */
export function resultLine(d: {
  route: DelegationRoute;
  who: string;
  status: DelegationStatus;
  cause?: string | undefined;
}): string {
  const who = d.route === 'self' ? 'I' : d.who;
  const cause = d.cause && !['event', 'self'].includes(d.cause) ? ` (${d.cause.replace(/_/g, ' ')})` : '';
  const mark =
    d.status === 'done' ? '✓' : d.status === 'waiting_owner' ? '?' : d.status === 'cancelled' ? '–' : '✗';
  return oneLine(`${mark} ${who}: ${STATUS_WORD[d.status]}${cause}.`);
}

/** How a target's event ends its delegation; null when the event does not end it (a split card: follow the children). */
export function endOfEvent(
  type: string,
  payload: Record<string, unknown>,
): { status: DelegationStatus; cause: string } | null {
  switch (type) {
    case 'DevOpsRequestCompleted':
      return payload.status === 'done'
        ? { status: 'done', cause: 'event' }
        : { status: 'failed', cause: 'event' };
    case 'DevOpsRequestCancelled':
      return { status: 'failed', cause: 'cancelled' };
    case 'ConsultationEnded': {
      if (payload.reason === 'asker_ended') return { status: 'cancelled', cause: 'asker_ended' };
      if (payload.outcome === 'answer' || payload.outcome === 'decision')
        return { status: 'done', cause: 'event' };
      return {
        status: 'no_answer',
        cause: typeof payload.reason === 'string' ? payload.reason : 'no_answer',
      };
    }
    case 'CardFinalized':
      return { status: 'done', cause: 'event' };
    case 'CardCancelled':
      return payload.cause === 'split' ? null : { status: 'failed', cause: 'cancelled' };
    default:
      return null;
  }
}
