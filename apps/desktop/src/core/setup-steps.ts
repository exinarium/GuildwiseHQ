import {
  type FixResult,
  fixWebPathOf,
  groupChecks,
  type PreflightCheck,
  type PreflightReport,
  type PreflightStepId,
  type ResolvedFix,
} from '@aom/shared';
import type { OsKind } from './elevate.ts';
import { canFix } from './fix-plan.ts';
import { stepSentence, stepTitle, WORDS } from './words.ts';

/** What a line shows: A2's states plus the app's own "not checked yet" (before the first report). */
export type LineState =
  | 'ok'
  | 'running'
  | 'needs_you'
  | 'failed'
  | 'waiting'
  | 'not_checked'
  | 'optional'
  | 'warning';

export interface LineCallout {
  title: string;
  body?: string;
}

export interface CheckLine {
  id: string;
  title: string;
  detail: string;
  state: LineState;
  /** Accessible name of the icon: the state in words. */
  stateLabel: string;
  button?: 'fix' | 'try-again' | 'try-again-admin' | 'create-passkey' | 'open';
  /** With the Open button: the web page where the person does the fix (opened in the default browser). */
  href?: string;
  callout?: LineCallout;
}

/** The server this computer is paired with and its id there: where a manual fix's web page is. */
export interface FixWeb {
  server: string;
  computerId: string;
}

export interface StepLine extends CheckLine {
  step: PreflightStepId;
  /** The drawn sentence under the title (none for the first step, whose figures come from the checks). */
  sentence?: string;
  open: boolean;
  checks: CheckLine[];
}

export interface SetupView {
  steps: StepLine[];
  more: CheckLine[];
  moreOpen: boolean;
  fixAll: boolean;
  connected: boolean;
}

/** The app's own memory of the last Fix: what failed and what the prompt refused. */
export interface FixMemory {
  results: Record<string, FixResult>;
  refused: string[];
  inFlight: string[];
}

export const STATE_LABELS: Record<LineState, string> = {
  ok: 'ok',
  running: 'running',
  needs_you: 'needs you',
  failed: 'failed',
  waiting: 'waiting',
  not_checked: 'not checked yet',
  optional: 'off',
  warning: 'warning',
};

/** Nothing to do on the line: ok, or off / not set up (never a problem, never counted). */
const quiet = (s: LineState): boolean => s === 'ok' || s === 'optional';

const ORDER: LineState[] = ['failed', 'needs_you', 'warning', 'running', 'not_checked', 'waiting', 'ok'];
/** The worst state of a step; a step whose lines are all off is ok. */
const worst = (states: LineState[]): LineState =>
  states.length ? (ORDER.find((s) => states.includes(s)) ?? 'ok') : 'waiting';

/** The full web address of a fix's page; undefined for an unknown fix or a server address that is not http(s). */
export function fixUrl(web: FixWeb | undefined, fixId: string): string | undefined {
  if (!web) return undefined;
  const path = fixWebPathOf(fixId, encodeURIComponent(web.computerId));
  if (!path) return undefined;
  try {
    const base = new URL(web.server);
    if (base.protocol !== 'https:' && base.protocol !== 'http:') return undefined;
  } catch {
    return undefined;
  }
  return `${web.server.replace(/\/+$/, '')}${path}`;
}

function line(
  check: PreflightCheck,
  fixes: Record<string, ResolvedFix>,
  memory: FixMemory,
  web?: FixWeb,
): CheckLine {
  const fixId = check.fixId;
  const base: CheckLine = {
    id: check.id,
    title: check.title,
    detail: check.detail,
    state: check.state,
    stateLabel: STATE_LABELS[check.state] ?? STATE_LABELS.optional,
  };
  if (fixId && memory.inFlight.includes(fixId))
    return { ...base, state: 'running', stateLabel: STATE_LABELS.running };
  if (quiet(check.state)) return base;
  if (fixId && memory.refused.includes(fixId))
    return {
      ...base,
      state: 'failed',
      stateLabel: STATE_LABELS.failed,
      button: 'try-again-admin',
      callout: { title: WORDS.refusedTitle, body: WORDS.refusedBody },
    };
  const failedFix = fixId ? memory.results[fixId] : undefined;
  if (failedFix && !failedFix.ok)
    return {
      ...base,
      state: 'failed',
      stateLabel: STATE_LABELS.failed,
      button: 'try-again',
      callout: { title: failedFix.detail },
    };
  if (canFix(check, fixes)) return { ...base, button: 'fix' };
  // a fix the person does (sign in to an AI, create the passkey, …): Open takes them to the page where it is done
  const href =
    fixId && (check.state === 'needs_you' || check.state === 'failed') ? fixUrl(web, fixId) : undefined;
  return href ? { ...base, button: 'open', href } : base;
}

const notChecked = (id: string, title: string): CheckLine => ({
  id,
  title,
  detail: WORDS.notChecked,
  state: 'not_checked',
  stateLabel: STATE_LABELS.not_checked,
});

/** A2's report (or none yet) → the six drawn steps plus "More checks". */
export function setupView(
  report: PreflightReport | null,
  fixes: Record<string, ResolvedFix>,
  os: OsKind,
  memory: FixMemory = { results: {}, refused: [], inFlight: [] },
  organization?: string,
  web?: FixWeb,
): SetupView {
  const grouped = groupChecks(report?.checks ?? []);
  const steps: StepLine[] = grouped.steps.map(({ id, checks }) => {
    const title = stepTitle(id, os, organization);
    const sentence = stepSentence(id, os);
    if (!report)
      return {
        ...notChecked(`step:${id}`, title),
        detail: sentence ?? WORDS.notChecked,
        step: id,
        ...(sentence ? { sentence } : {}),
        open: false,
        checks: [],
      };
    const lines = checks.map((c) => line(c, fixes, memory, web));
    // The separate account is made by the install itself: on Linux and macOS no check reports it, so a runner that
    // answers with a report (it runs as that account) is the proof the step is done.
    const state = id === 'separation' && lines.length === 0 ? 'ok' : worst(lines.map((l) => l.state));
    const bad = lines.find((l) => !quiet(l.state) && l.state !== 'waiting');
    return {
      id: `step:${id}`,
      title,
      detail: bad?.detail ?? sentence ?? lines.find((l) => l.id === 'free-disk')?.detail ?? '',
      state,
      stateLabel: STATE_LABELS[state],
      step: id,
      ...(sentence ? { sentence } : {}),
      open: !!bad,
      checks: lines,
    };
  });
  const more = grouped.more.map((c) => line(c, fixes, memory, web));
  const all = [...steps.flatMap((s) => s.checks), ...more];
  return {
    steps,
    more,
    moreOpen: more.some((l) => !quiet(l.state)),
    fixAll: all.some((l) => l.button === 'fix' || l.button === 'try-again' || l.button === 'try-again-admin'),
    connected:
      !!report && steps.every((s) => s.state === 'ok' || (s.step === 'safety' && s.state === 'waiting')),
  };
}
