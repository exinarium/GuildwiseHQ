import type { InstallerStatus, InstallerStep, InstallerStepStatus } from '@aom/shared';

/**
 * The step the terminal installer is really at, from what it reported. The list is the installer's own reports of
 * the current run, in the order they came in, so it follows the installer's order without a copy of it here. A row is
 * busy only when the installer reported that step started (or waiting) and nothing later replaced it.
 */
export type StepRowState = 'busy' | 'waiting' | 'done' | 'warn' | 'failed' | 'skipped' | 'off';

export interface StepRow {
  name: string;
  state: StepRowState;
  detail: string;
  at: string;
  /** Only on a waiting row, when the installer sent it. */
  limitSeconds?: number;
}

export interface InstallerView {
  /** The current run's steps, in the installer's order. */
  rows: StepRow[];
  /** The one busy or waiting row, if any. */
  current: StepRow | null;
  /** The "Health checks" milestone. */
  checks: 'pending' | 'current' | 'done';
}

type Kind = 'open' | 'wait' | 'done' | 'warn' | 'failed' | 'skipped' | 'off';

/** How each reported status reads. A new status must be mapped here (a compile error otherwise). */
const KIND = {
  start: 'open',
  info: 'open',
  waiting: 'wait',
  needs_you: 'wait',
  ok: 'done',
  done: 'done',
  warn: 'warn',
  fail: 'failed',
  skipped: 'skipped',
  off: 'off',
} as const satisfies Record<InstallerStepStatus, Kind>;

/** Statuses that make a row: a step the installer started, waits in, skipped or switched off. */
const MAKES_ROW = new Set<InstallerStepStatus>(['start', 'waiting', 'skipped', 'off']);
/** The run's start and end markers: never a row. */
const META = new Set(['installer', 'summary']);

const CLOSED: Record<Exclude<Kind, 'open' | 'wait'>, StepRowState> = {
  done: 'done',
  warn: 'warn',
  failed: 'failed',
  skipped: 'skipped',
  off: 'off',
};

/** The steps of the current run: after the last start marker for this session's system (a re-run starts afresh). */
function currentRun(status: InstallerStatus): InstallerStep[] {
  const steps = status.steps;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s && s.step === 'installer' && s.status === 'start' && s.detail === status.os)
      return steps.slice(i + 1);
  }
  return steps;
}

interface Building {
  name: string;
  last: InstallerStep;
  /** When the entry that made the row came in. */
  madeAt: string;
  /** Index in the run of the row's last entry. */
  lastIndex: number;
}

export function installerView(status: InstallerStatus | undefined): InstallerView {
  if (!status) return { rows: [], current: null, checks: 'pending' };
  const run = currentRun(status);
  const built: Building[] = [];
  const byName = new Map<string, Building>();
  run.forEach((entry, index) => {
    if (META.has(entry.step)) return;
    const row = byName.get(entry.step);
    if (row) {
      row.last = entry;
      row.lastIndex = index;
      return;
    }
    if (!MAKES_ROW.has(entry.status)) return;
    const made: Building = { name: entry.step, last: entry, madeAt: entry.at, lastIndex: index };
    built.push(made);
    byName.set(entry.step, made);
  });

  const finished = status.state === 'done' || status.state === 'expired';
  const isOpen = (b: Building) => {
    const kind = KIND[b.last.status];
    return kind === 'open' || kind === 'wait';
  };
  const currentBuilt = finished ? undefined : built.findLast(isOpen);

  const lines = [...status.doctor, ...(status.checks ?? [])].map((l) => l.at);
  const firstLine = lines.length > 0 ? lines.reduce((a, b) => (b < a ? b : a)) : undefined;

  let current: StepRow | null = null;
  const rows = built.map((b): StepRow => {
    const base = { name: b.name, detail: b.last.detail, at: b.last.at };
    const kind = KIND[b.last.status];
    if (b === currentBuilt) {
      // A wait that ends well is not reported: any later report means the step is working again.
      const waiting =
        kind === 'wait' && b.lastIndex === run.length - 1 && !lines.some((at) => at > b.last.at);
      const row: StepRow = waiting
        ? {
            ...base,
            state: 'waiting',
            ...(b.last.limitSeconds !== undefined ? { limitSeconds: b.last.limitSeconds } : {}),
          }
        : { ...base, state: 'busy' };
      current = row;
      return row;
    }
    // An open step the installer moved on from is done (older scripts never report ok for most steps).
    if (kind === 'open' || kind === 'wait') return { ...base, state: 'done' };
    return { ...base, state: CLOSED[kind] };
  });

  let checks: InstallerView['checks'] = 'pending';
  if (status.state === 'done' && status.result === 'success') checks = 'done';
  else if (firstLine !== undefined) {
    if (built.some((b) => firstLine <= b.madeAt)) checks = 'done';
    else if (!finished) checks = 'current';
  }
  return { rows, current, checks };
}

/** A time limit the way the terminal words it: "30 seconds", "1 minute", "3 minutes". */
export function humanLimit(seconds: number): string {
  if (seconds >= 60 && seconds % 60 === 0) {
    const m = seconds / 60;
    return m === 1 ? '1 minute' : `${m} minutes`;
  }
  return seconds === 1 ? '1 second' : `${seconds} seconds`;
}

/** The "Now" line for the current row: a headline and, for a wait, what it waits for. Never a skip key. */
export function nowLine(row: StepRow): { headline: string; detail: string | null } {
  if (row.state !== 'waiting') return { headline: `Now on your computer: ${row.name}`, detail: null };
  const name = row.name.charAt(0).toLowerCase() + row.name.slice(1);
  const what = row.detail.trim().replace(/\.$/, '');
  const limit = row.limitSeconds !== undefined ? ` (at most ${humanLimit(row.limitSeconds)})` : '';
  return {
    headline: `Your terminal is waiting for you: ${name}`,
    detail: what ? `Waiting for ${what}${limit}.` : null,
  };
}
