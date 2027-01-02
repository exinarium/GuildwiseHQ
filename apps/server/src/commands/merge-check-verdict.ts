import {
  failureKey,
  type KnownEnvFailure,
  knownFailureOf,
  MERGE_CHECK_BATCH_MAX,
  type MergeCheckResult,
  type MergeCheckTest,
  mergeCheckVerdict,
  type PostMergeFailingTest,
} from '@aom/shared';

/**
 * The decisions of the merge-check queue, as pure functions: whether a card is queued or lands as today, which queued
 * entries form the next batch, how big a batch may be, what a service result means for the cards of a batch and what the
 * lane does next. The queue itself (events, projections, runner commands) applies these decisions; nothing here reads a
 * database, so every rule is tested on its own.
 */

/** Jobs that did not run before the lane is paused with a Desk item for DevOps. */
export const MERGE_CHECK_NOT_RUN_MAX = 3;
/** Recent finished jobs whose median duration chooses the batch size. */
export const MERGE_CHECK_DURATION_SAMPLES = 5;
/** Below this median job time a batch holds 4 cards. */
export const MERGE_CHECK_SHORT_JOB_MS = 15 * 60_000;
/** Up to this median job time a batch holds 6 cards; above it, the service's maximum. */
export const MERGE_CHECK_LONG_JOB_MS = 45 * 60_000;

/** The card note when a card lands without the check because this computer has no merge-check service. */
export const LANDED_WITHOUT_SERVICE_NOTE = 'landed without a merge check: not available on this computer';
/** The card note when the repository has no confirmed unit suite to run. */
export const LANDED_WITHOUT_SUITES_NOTE = 'landed without a merge check: no confirmed unit suites';
/** The card note when a failing test passed on the confirm run of the same candidate. */
export const FLAKY_NOTE = 'failed once, passed on a second run';

const suiteKey = (s: string): string => s.trim().toLowerCase();

// ------------------------------------------------------------------------------------------------ entering the queue

export interface LandingRouteInput {
  action: 'merge' | 'pr' | string;
  /** projects.merge_check_enabled. */
  enabled: boolean;
  /** Confirmed unit suites of the card's repository. */
  suiteCount: number;
  /** The card's home workstation announces the merge-check capability (the service is installed there). */
  workstationCapable: boolean;
  /** The lane had its first green run on the working branch alone: only then does the check hold cards. */
  laneArmed: boolean;
}

export type LandingRoute =
  | { mode: 'queue' }
  /** Land as today (`finalize.execute`) with the run after the merge. `note` goes on the card; `notifyOwner` once per computer. */
  | { mode: 'direct'; note: string | null; notifyOwner: boolean };

/**
 * Where a card in the finalize flow goes. Only merges are checked (a pull request is merged by a person on the forge).
 * A computer that cannot run the service (a Mac, WSL without systemd) or has not installed it yet lands as today and says
 * so; the owner is told once per computer how to switch it on. A lane holds cards only after its first green run on the
 * working branch alone. Once armed, a service that is down holds the cards (the lane pauses after
 * `MERGE_CHECK_NOT_RUN_MAX` jobs that did not run), because the check worked there before.
 */
export function landingRoute(i: LandingRouteInput): LandingRoute {
  if (i.action !== 'merge' || !i.enabled) return { mode: 'direct', note: null, notifyOwner: false };
  if (i.suiteCount === 0) return { mode: 'direct', note: LANDED_WITHOUT_SUITES_NOTE, notifyOwner: false };
  if (!i.workstationCapable) return { mode: 'direct', note: LANDED_WITHOUT_SERVICE_NOTE, notifyOwner: true };
  if (!i.laneArmed) return { mode: 'direct', note: null, notifyOwner: false };
  return { mode: 'queue' };
}

// ------------------------------------------------------------------------------------------------ forming a batch

export interface QueuedEntry {
  id: string;
  /** Event seq of MergeCheckQueued: first come, first served; never changes. */
  position: number;
  workstationId: string;
  /** Bisection: the most entries a batch starting here may hold; null: the lane cap. */
  batchCap: number | null;
}

/**
 * The batch size from the measured time of the lane's recent jobs (median of the last five; none yet: the estimate,
 * for example the suites' summed time limits). Long jobs make few runs an hour, so more cards share one run.
 */
export function laneCap(recentDurationsMs: readonly number[], estimateMs: number): number {
  const recent = recentDurationsMs.slice(-MERGE_CHECK_DURATION_SAMPLES);
  const ms = recent.length === 0 ? estimateMs : median(recent);
  if (ms < MERGE_CHECK_SHORT_JOB_MS) return 4;
  if (ms <= MERGE_CHECK_LONG_JOB_MS) return 6;
  return MERGE_CHECK_BATCH_MAX;
}

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/**
 * The next batch: the first queued entry and the consecutive queued entries after it that live on the same home
 * workstation (card branches are only in that clone), up to the lane cap or the first entry's bisection cap. An entry of
 * another workstation ends the batch, so the order never changes.
 */
export function nextBatch(queued: readonly QueuedEntry[], cap: number): QueuedEntry[] {
  const ordered = [...queued].sort((a, b) => a.position - b.position);
  const first = ordered[0];
  if (!first) return [];
  const max = Math.max(1, Math.min(cap, first.batchCap ?? cap, MERGE_CHECK_BATCH_MAX));
  const out: QueuedEntry[] = [];
  for (const e of ordered) {
    if (out.length >= max || e.workstationId !== first.workstationId) break;
    out.push(e);
  }
  return out;
}

/** Bisection of a red batch: the front half is tested next, the rest keeps its places and its own cap. */
export function splitCaps(entryIds: readonly string[]): Array<{ entryId: string; batchCap: number }> {
  const front = Math.ceil(entryIds.length / 2);
  return entryIds.map((entryId, i) => ({ entryId, batchCap: i < front ? front : entryIds.length - front }));
}

// ------------------------------------------------------------------------------------------------ judging a result

export interface SuiteFailing {
  suite: string;
  failing: PostMergeFailingTest[];
}

/** What fails on a base tree without any card, per suite key; null: not known for that tree. */
export type BaseFailing = ReadonlyMap<string, ReadonlyArray<{ file: string; name: string }>> | null;

export type BatchVerdict = 'green' | 'red' | 'unknown_base' | 'conflict' | 'not_run' | 'limit';

export interface JudgedBatch {
  verdict: BatchVerdict;
  /**
   * Failures that are the batch's own (red), or not yet known on the base (unknown_base). On `not_run` the lists only
   * show what failed in the suites that ran; nothing acts on them.
   */
  cardFailing: SuiteFailing[];
  /** Failures that also happen on the base tree without the cards: reported, never held for. */
  baseFailing: SuiteFailing[];
  /** Known environment-only failures, shown only. */
  knownFailing: SuiteFailing[];
}

/** A failed suite that names no test still fails as a whole: it is matched by this placeholder. */
const WHOLE_SUITE: PostMergeFailingTest = { file: '', name: '' };

/**
 * The verdict of one service result for the cards of a batch. Starts from `mergeCheckVerdict`: a conflict is a
 * conflict; a job or suite that ran out of time, or ended on a limit, is never the cards' fault (`limit`); anything else
 * without a verdict did not run. For failed suites, known environment-only failures and failures of the base tree are
 * dropped; red only when a failing test is left. A failing test on a base tree that is not known yet asks for a baseline
 * job first (`unknown_base`). A suite that could not run makes the whole job not run, whatever else failed: never green,
 * red or a baseline, so a part run never confirms, splits, blames or lands a card.
 */
export function judgeBatch(
  result: MergeCheckResult,
  knownList: readonly KnownEnvFailure[],
  baseFailing: BaseFailing,
  repoId: string,
): JudgedBatch {
  const out: JudgedBatch = { verdict: 'not_run', cardFailing: [], baseFailing: [], knownFailing: [] };
  const v = mergeCheckVerdict(result);
  if (v === 'conflict') return { ...out, verdict: 'conflict' };
  const limit =
    result.status === 'timed_out' ||
    result.reasonKind === 'limit' ||
    result.suites.some((s) => s.outcome === 'timed_out');
  if (limit) return { ...out, verdict: 'limit' };
  if (result.status !== 'done' || result.tested === null || result.suites.length === 0) return out;

  for (const s of result.suites) {
    if (s.outcome !== 'failed') continue;
    const failing = s.failing.length > 0 ? s.failing : [WHOLE_SUITE];
    const base = new Set((baseFailing?.get(suiteKey(s.name)) ?? []).map(failureKey));
    const card: PostMergeFailingTest[] = [];
    const onBase: PostMergeFailingTest[] = [];
    const known: PostMergeFailingTest[] = [];
    for (const f of failing) {
      if (f !== WHOLE_SUITE && knownFailureOf(knownList, repoId, s.name, f)) known.push(f);
      else if (base.has(failureKey(f))) onBase.push(f);
      else card.push(f);
    }
    if (card.length > 0) out.cardFailing.push({ suite: s.name, failing: card });
    if (onBase.length > 0) out.baseFailing.push({ suite: s.name, failing: onBase });
    if (known.length > 0) out.knownFailing.push({ suite: s.name, failing: known });
  }
  // a suite that could not run: the job cannot judge the batch, whatever else failed (a part run never blames,
  // confirms, splits or lands a card); the cards are tested again in full
  if (result.suites.some((s) => s.outcome === 'could_not_run')) return { ...out, verdict: 'not_run' };
  if (out.cardFailing.length > 0) return { ...out, verdict: baseFailing === null ? 'unknown_base' : 'red' };
  return { ...out, verdict: 'green' };
}

/** Why a job did not run, for the card note and the Desk item: the job's reason, else the suites that could not run. */
export function notRunReason(result: MergeCheckResult): string {
  if (result.reason) return result.reason;
  const parts = result.suites
    .filter((s) => s.outcome === 'could_not_run')
    .map((s) => `suite ${s.name} could not run${s.reason ? `: ${s.reason}` : ''}`);
  return parts.length > 0 ? parts.join('; ') : 'no reason given';
}

/** The base results a baseline job gives: per suite key, the tests that failed on the working branch alone. */
export function baseFailingOf(
  result: MergeCheckResult,
): Map<string, Array<{ file: string; name: string }>> | null {
  if (result.status !== 'done' || result.suites.some((s) => s.outcome !== 'passed' && s.outcome !== 'failed'))
    return null;
  const out = new Map<string, Array<{ file: string; name: string }>>();
  for (const s of result.suites) {
    if (s.outcome !== 'failed') continue;
    out.set(
      suiteKey(s.name),
      (s.failing.length > 0 ? s.failing : [WHOLE_SUITE]).map((f) => ({ file: f.file, name: f.name })),
    );
  }
  return out;
}

/**
 * The tests of a baseline or confirm job: only the suites with failures, and only their failing test files when every
 * failure names one (else the whole suite).
 */
export function failingTests(
  failing: readonly SuiteFailing[],
  suiteOf: (name: string) => MergeCheckTest['suite'] | undefined,
): MergeCheckTest[] {
  const out: MergeCheckTest[] = [];
  for (const f of failing) {
    const suite = suiteOf(f.suite);
    if (!suite) continue;
    const files = [...new Set(f.failing.map((t) => t.file.trim()))];
    out.push(files.length > 0 && files.every((x) => x !== '') ? { suite, files } : { suite });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ what the lane does

export interface BatchContext {
  entryIds: readonly string[];
  /** The ref of each entry, in the same order (the service names merges and conflicts by ref). */
  refs: readonly string[];
  /** The batch was a confirm run of the same candidate after a red batch of one. */
  confirm: boolean;
  /** Jobs of these entries that did not run so far, before this one. */
  attempts: number;
}

export type LaneStep =
  /** Land exactly the tested result; report base failures (one fix card per suite) and flaky ones. */
  | { kind: 'land'; baseFailing: SuiteFailing[]; flaky: SuiteFailing[] }
  /** Run the working branch alone, only the failing tests, then judge again. */
  | { kind: 'baseline'; failing: SuiteFailing[] }
  /** Run only the failing tests once more on the same candidate before the card gets the blame. */
  | { kind: 'confirm'; failing: SuiteFailing[] }
  /** Bisect: requeue with these caps, the front half next. */
  | { kind: 'split'; caps: Array<{ entryId: string; batchCap: number }> }
  /** The card at fault goes back to Build with its failures. */
  | { kind: 'fail'; entryId: string; failing: SuiteFailing[]; baseFailing: SuiteFailing[] }
  /** The entry with this ref takes the conflict route; the others are requeued. */
  | { kind: 'conflict'; entryId: string | null }
  /** Back to the queue, places kept; `pause` once the tries are used up or retrying cannot help. */
  | { kind: 'requeue'; reason: 'not_run' | 'limit'; pause: boolean };

/**
 * What the lane does after a batch result. A failure that is also on the base never holds a card. A red batch of more
 * than one is cut in half. A red batch of one is first run again on the same candidate (only the failing test files);
 * only a second failure sends the card back. A failure that passes on that second run is flaky: the card lands.
 */
export function laneStep(
  batch: BatchContext,
  judged: JudgedBatch,
  firstFailing: SuiteFailing[] | null = null,
): LaneStep {
  switch (judged.verdict) {
    case 'green':
      return {
        kind: 'land',
        baseFailing: judged.baseFailing,
        flaky: batch.confirm ? (firstFailing ?? []) : [],
      };
    case 'unknown_base':
      return { kind: 'baseline', failing: judged.cardFailing };
    case 'conflict':
      return { kind: 'conflict', entryId: null };
    case 'limit':
      return { kind: 'requeue', reason: 'limit', pause: true };
    case 'not_run':
      return { kind: 'requeue', reason: 'not_run', pause: batch.attempts + 1 >= MERGE_CHECK_NOT_RUN_MAX };
    case 'red': {
      if (batch.entryIds.length > 1) return { kind: 'split', caps: splitCaps(batch.entryIds) };
      if (!batch.confirm) return { kind: 'confirm', failing: judged.cardFailing };
      return {
        kind: 'fail',
        entryId: batch.entryIds[0] as string,
        failing: judged.cardFailing,
        baseFailing: judged.baseFailing,
      };
    }
  }
}

/** The entry a conflict names, by the card ref the service reports. */
export function conflictEntry(batch: BatchContext, ref: string | null | undefined): string | null {
  if (!ref) return null;
  const i = batch.refs.indexOf(ref);
  return i < 0 ? null : (batch.entryIds[i] ?? null);
}

// ------------------------------------------------------------------------------------------------ what a landing covered

/** A unit suite the merge check ran whole and judged on the tested result that landed: it need not run after the merge. */
export interface CoveredSuite {
  name: string;
  /** unitSuiteKey: the name and the command the suite ran. */
  key: string;
  /** False: it failed only in failures that also fail on the working branch without the cards, or known ones. */
  passed: boolean;
}

/**
 * The suites a landing covered: every suite the whole-suite run of the tested tree ran whole and judged (passed, or
 * failed only in base or known failures), except flaky suites (they failed once and run again after the merge) and
 * suites that could not run or timed out. A suite without a recorded key is not covered.
 */
export function coveredSuites(
  whole: readonly { name: string; outcome: string }[],
  keys: Readonly<Record<string, string>> | null | undefined,
  flaky: readonly SuiteFailing[],
): CoveredSuite[] {
  if (!keys) return [];
  const flakyKeys = new Set(flaky.map((f) => suiteKey(f.suite)));
  const out: CoveredSuite[] = [];
  const seen = new Set<string>();
  for (const s of whole) {
    const name = suiteKey(s.name);
    const key = keys[name];
    if (!key || seen.has(name) || flakyKeys.has(name)) continue;
    if (s.outcome !== 'passed' && s.outcome !== 'failed') continue;
    seen.add(name);
    out.push({ name: s.name, key, passed: s.outcome === 'passed' });
  }
  return out;
}
