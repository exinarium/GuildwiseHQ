import type { FindingKind, PrReviewRunResult } from '@aom/shared';
import type { RuntimeEvent } from '../../adapters/types.ts';
import {
  type BenchmarkCase,
  classifyFinding,
  type FindingClass,
  isSeeded,
  kindOf,
  type Manifest,
  scoreCase,
} from './set.ts';

export type Verdict =
  | 'caught'
  | 'caught-wrong-kind'
  | 'caught-wrong-reason'
  | 'missed'
  | 'clean'
  | 'false-alarm'
  | 'errored';

export interface SampleError {
  /** timeout | failed | contaminated */
  kind: 'timeout' | 'failed' | 'contaminated';
  code?: string;
  phase?: string;
  message?: string;
}

export interface Classification {
  verdict: Verdict;
  /** Per finding, in the reviewer's order (seeded cases only). */
  findingClasses: FindingClass[];
  /** The kind of each finding, in the reviewer's order (a missing kind is `defect`). */
  findingKinds: FindingKind[];
  /** Clean: the kinds of the findings at or above the blocking severity. */
  falseAlarmKinds: FindingKind[];
  /** Seeded: findings at no defect location, by kind. */
  extraByKind: Partial<Record<FindingKind, number>>;
  /** A caught defect whose best match is below the case's minimum severity. */
  underRated: boolean;
  /** Seeded: findings at no defect location. */
  extraFindings: number;
  extraFindingsAtOrAboveBlocking: number;
  /** Clean: findings at or above the blocking severity, and the notes below it. */
  falseAlarms: number;
  notes: number;
  error: SampleError | null;
}

const empty = {
  findingClasses: [],
  findingKinds: [],
  falseAlarmKinds: [],
  extraByKind: {},
  underRated: false,
  extraFindings: 0,
  extraFindingsAtOrAboveBlocking: 0,
  falseAlarms: 0,
  notes: 0,
};

/**
 * The verdict of one sample. Errored samples (timeout, failure, contamination) get no score and are never missed;
 * every completed sample is scored by the set's own rules (scoreCase), never by a copy of them.
 */
export function classifySample(
  manifest: Pick<Manifest, 'blockingSeverity'>,
  entry: BenchmarkCase,
  result: PrReviewRunResult,
  contamination: string | null = null,
): Classification {
  if (contamination)
    return { ...empty, verdict: 'errored', error: { kind: 'contaminated', message: contamination } };
  if (result.outcome === 'timeout')
    return { ...empty, verdict: 'errored', error: { kind: 'timeout', phase: result.phase } };
  if (result.outcome === 'failed')
    return {
      ...empty,
      verdict: 'errored',
      error: { kind: 'failed', code: result.code, message: result.error },
    };
  if (result.outcome === 'unchanged')
    return {
      ...empty,
      verdict: 'errored',
      error: { kind: 'failed', code: 'error', message: 'nothing was reviewed' },
    };
  const findings = result.findings.map(({ anchored: _a, ...f }) => f);
  const score = scoreCase(entry, findings, manifest.blockingSeverity);
  const findingKinds = findings.map(kindOf);
  if (score.kind === 'clean')
    return {
      ...empty,
      verdict: score.outcome,
      findingKinds,
      falseAlarmKinds: score.falseAlarmKinds,
      falseAlarms: score.falseAlarms,
      notes: score.belowThreshold,
      error: null,
    };
  return {
    ...empty,
    verdict: score.outcome,
    findingClasses: isSeeded(entry) ? findings.map((f) => classifyFinding(entry, f)) : [],
    findingKinds,
    extraByKind: score.extraByKind,
    underRated: score.severityMet === false,
    extraFindings: score.extraFindings,
    extraFindingsAtOrAboveBlocking: score.extraFindingsAtOrAboveBlocking,
    error: null,
  };
}

/**
 * Whether the reviewer's tool calls reached the hidden material (the set folder, the manifest, the oracles or the
 * expected finding). Returns what was seen, or null. A bare "oracle" word or the fixture's own files are not flagged.
 */
export function contaminationOf(
  events: readonly RuntimeEvent[],
  markers: { setRoot: string; expectedFinding?: string },
): string | null {
  const needles = [markers.setRoot, 'review-defects', 'manifest.json', 'oracles/'];
  const expected = markers.expectedFinding?.trim().slice(0, 60);
  for (const ev of events) {
    const text = ev.kind === 'tool' ? `${ev.name} ${ev.summary}` : ev.kind === 'progress' ? ev.text : '';
    if (!text) continue;
    const hit = needles.find((n) => n && text.includes(n));
    if (hit) return `a tool call touched ${JSON.stringify(hit)}`;
    if (expected && text.includes(expected)) return 'a tool call held the expected finding';
  }
  return null;
}
