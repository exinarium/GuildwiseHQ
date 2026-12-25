/**
 * A chat turn cut off without an answer (docs/design/ceo-front-door.md section 5, "Cut-off turns"): the server starts the
 * same turn again once when it knows that nothing outside the chat was done; otherwise the owner's message is marked
 * "This message was not answered" with "Send again". Not knowing counts as an action.
 */

/** What the server knows about a turn that ended without an answer. */
export interface CutOffFacts {
  /** An owner turn (CEO mode 'owner', or the owner's direct chat). Order turns and mentions are never retried here. */
  ownerTurn: boolean;
  /** This turn is already the automatic retry. */
  isRetry: boolean;
  /** A state-changing request (durable mark) or a state-changing local tool was seen. */
  acted: boolean;
  /** The turn could change things on the machine with local tools. Unknown: true. */
  localTools: boolean;
  /** The server watched the whole turn: started in this process, no connection gap, the runner reports tool activity. */
  observedAll: boolean;
}

export type CutOffDecision = 'retry' | 'not_answered';

export function cutOffDecision(f: CutOffFacts): CutOffDecision {
  if (!f.ownerTurn || f.isRetry || f.acted) return 'not_answered';
  // a turn with local tools that the server did not watch whole may have changed something: unknown counts as acted
  if (f.localTools && !f.observedAll) return 'not_answered';
  return 'retry';
}

/** What the server knows when a runner reports the profile of a turn (GWP-729). */
export interface ProfileReportFacts {
  /** A CEO owner turn of the reporting workstation, still running in this process. */
  ownerTurn: boolean;
  /** A profile was already accepted for this turn (a report counts once). */
  reported: boolean;
  /** A tool segment or a request of this turn was already seen. */
  toolSeen: boolean;
  acted: boolean;
  /** Watched since its start: no connection gap, not rebuilt after a server restart. */
  observedAll: boolean;
}

/** A report counts only when it is the first, in time (before any tool of the turn) and the turn was watched whole so far. */
export function profileReportCounts(f: ProfileReportFacts): boolean {
  return f.ownerTurn && !f.reported && !f.toolSeen && !f.acted && f.observedAll;
}

/** May the turn change the machine with local tools? An accepted report wins; else the view at start; unknown: true. */
export function localToolsOf(
  reported: 'full' | 'restricted' | null | undefined,
  atStart: boolean | null | undefined,
): boolean {
  if (reported === 'restricted') return false;
  if (reported === 'full') return true;
  return atStart ?? true;
}

/** Requests that only read.Anything else, also a method this list does not know, changes state. */
const READ_METHODS: ReadonlySet<string> = new Set([
  'card.get',
  'thread.read',
  'ledger.search',
  'card.facts',
  'question.status',
  'test.files.status',
  'deploy.status',
  'env.suites',
  'consult.show',
  'phase.list',
  'org.catalogue',
  'org.validate',
  'skill.show',
  'skill.list',
  'session.show',
  'board.show',
  'runner.status',
  'runner.logs',
  'source.read',
  'source.attachments',
  'source.attachment',
  'card.attachments',
]);

/** `aom ceo` ops that only read (with the sub-command that reads, where the op has several). */
const READ_CEO_OPS: ReadonlySet<string> = new Set([
  'snapshot',
  'show',
  'search',
  'route',
  'costs',
  'backlog',
  'devops_status',
  'diag',
]);
const READ_CEO_SUBS: Readonly<Record<string, string>> = {
  task: 'list',
  topic: 'list',
  job: 'repeats',
  permission: 'poll',
};

/** Does this rpc change anything outside the chat? Only an explicit read returns false. */
export function rpcChangesState(method: string, params: unknown): boolean {
  if (READ_METHODS.has(method) || method.startsWith('graph.')) return false;
  if (method !== 'ceo') return true;
  const p = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
  const op = typeof p.op === 'string' ? p.op : '';
  if (READ_CEO_OPS.has(op)) return false;
  const sub = READ_CEO_SUBS[op];
  if (sub !== undefined && p.sub === sub) return false;
  if ((op === 'act' || op === 'delegate') && p.dryRun === true) return false;
  return true;
}

/** Local tools that only read. Any other tool (Bash, Edit, Write, MCP, unknown names) may change the machine. */
const READ_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'WebSearch',
  'WebFetch',
  'TodoWrite',
  'NotebookRead',
]);

export function toolChangesState(name: string): boolean {
  return !READ_TOOLS.has(name);
}
