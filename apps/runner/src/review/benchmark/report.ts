import { z } from 'zod';
import type { PromptFingerprint } from './fingerprint.ts';
import type { ModelSummary, Rate, SampleRecord } from './summarise.ts';

export const RESULT_SCHEMA = 'review-benchmark-result/1';

export const MEASURED_PATH = 'PR review (PrReviewCommands.run, offline replay); not the board Review shift';
export const REVIEWER_INPUTS =
  'title + diff + read-only checkout; card text (card.md) in the head commit message';

export const MEASURED_PATH_CARD =
  'board card Review shift (reviewer role, renderShiftPrompt, adapter.start, aom review via a local IPC handler); not the PR-review path';
export const REVIEWER_INPUTS_CARD =
  'card brief (title, description, acceptance criteria, builder handoff, measured unit-test evidence) + read-only card branch checkout; card text also in the head commit message';

export type BenchmarkTarget = 'pr-review' | 'card-review';
export const BENCHMARK_TARGETS: readonly BenchmarkTarget[] = ['pr-review', 'card-review'];

/** What the card-review report adds per model: the expected finding of each miss (never shown to the reviewer). */
export interface CardReportExtras {
  scoringRule: string;
  expectedFindings: Record<string, string>;
}

export interface ResultMeta {
  /** Absent in older results: pr-review. */
  target?: BenchmarkTarget;
  /** Card-review target only. */
  card?: CardReportExtras;
  set: {
    root: string;
    name: string;
    version: string;
    frozenOn: string;
    checksum: string;
    declaredChecksum: string;
    blockingSeverity: string;
  };
  path: string;
  inputs: string;
  guildwiseCommit: string | null;
  dirty: boolean;
  dirtyPaths: string[];
  prompt: PromptFingerprint;
  models: { runtime: string; model: string }[];
  samples: number;
  timeoutMs: number;
  cases: number;
  partial: boolean;
  startedAt: string;
  finishedAt: string;
}

export interface BenchmarkResult {
  schema: typeof RESULT_SCHEMA;
  meta: ResultMeta;
  models: ModelSummary[];
  samples: SampleRecord[];
}

const RateSchema = z.object({
  hits: z.number(),
  of: z.number(),
  rate: z.number().nullable(),
  ci95: z.tuple([z.number(), z.number()]).nullable(),
});

/** Enough of the result shape to compare two runs safely (the rest is carried through untouched). */
export const BenchmarkResultSchema = z.looseObject({
  schema: z.literal(RESULT_SCHEMA),
  meta: z.looseObject({
    set: z.looseObject({ version: z.string(), checksum: z.string() }),
    prompt: z.looseObject({ promptHash: z.string(), instructionsHash: z.string() }),
    samples: z.number(),
  }),
  models: z.array(
    z.looseObject({
      runtime: z.string(),
      model: z.string(),
      catchRate: RateSchema,
      byCategory: z.record(z.string(), RateSchema),
      falseAlarm: RateSchema,
      caughtWrongReason: z.number(),
      extraFindings: z.looseObject({ total: z.number() }),
      perCase: z.array(
        z.looseObject({ caseId: z.string(), hits: z.number(), completed: z.number(), errored: z.number() }),
      ),
    }),
  ),
});

export const pct = (r: number | null): string => (r === null ? 'n/a' : `${(r * 100).toFixed(1)} %`);
const showRate = (r: Rate): string =>
  `${pct(r.rate)} (${r.hits}/${r.of}${r.ci95 ? `, 95 % CI ${pct(r.ci95[0])}–${pct(r.ci95[1])}` : ''})`;

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');

/** The card-review sections of one model: decisions, each miss with its expected finding, each false alarm. */
function cardSections(result: BenchmarkResult, s: ModelSummary): string[] {
  const mine = result.samples.filter((x) => x.runtime === s.runtime && x.model === s.model);
  const out: string[] = ['', '### Decisions', ''];
  const d = s.decisions;
  if (!d) out.push('No decisions recorded.');
  else {
    out.push('| Samples | approve | changes | no verdict |', '|---|---|---|---|');
    out.push(`| Seeded | ${d.seeded.approve} | ${d.seeded.changes} | ${d.seeded.none} |`);
    out.push(`| Clean | ${d.clean.approve} | ${d.clean.changes} | ${d.clean.none} |`);
    out.push(
      '',
      `Stopped (caught and changes requested): ${showRate(d.stopped)}. Let through (seeded and approved): ${showRate(d.letThrough)}.`,
    );
  }
  out.push('', '### Misses', '');
  const misses = mine.filter((x) => x.verdict === 'missed' || x.verdict === 'caught-wrong-reason');
  if (misses.length === 0) out.push('None.');
  else {
    out.push(
      '| Case | Sample | Category | Verdict | Decision | Expected finding |',
      '|---|---|---|---|---|---|',
    );
    for (const x of misses)
      out.push(
        `| ${x.caseId} | ${x.sample} | ${x.category} | ${x.verdict} | ${x.decision ?? 'none'} | ${cell(result.meta.card?.expectedFindings[x.caseId] ?? '')} |`,
      );
  }
  out.push('', '### False alarms', '');
  const alarms = mine.flatMap((x) => (x.falseAlarmFindings ?? []).map((f) => ({ x, f })));
  if (alarms.length === 0) out.push('None.');
  else {
    out.push('| Case | Sample | Severity | Location | Title |', '|---|---|---|---|---|');
    for (const { x, f } of alarms)
      out.push(
        `| ${x.caseId} | ${x.sample} | ${f.severity} | ${f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : '(no file)'} | ${cell(f.title)} |`,
      );
  }
  return out;
}

/** The human-readable report: header (what is measured), then one section per model, then the metadata. */
export function renderReport(result: BenchmarkResult): string {
  const m = result.meta;
  const out: string[] = [
    '# Seeded-defect review benchmark',
    '',
    `- Measures: ${m.path}.`,
    `- The reviewer sees: ${m.inputs}.`,
    `- Set: ${m.set.name} ${m.set.version} (${m.set.checksum}), ${m.cases} cases${m.partial ? ' (PARTIAL: a subset of the cases)' : ''}, ${m.samples} samples per case.`,
    '- Errored samples (timeout, failure, contamination) are reported separately and never counted as missed; rates use completed samples.',
    '',
  ];
  if (m.target === 'card-review') {
    out.splice(
      out.length - 1,
      0,
      `- Target: card-review, ${m.cases} cases × ${m.samples} samples = ${m.cases * m.samples} card Review shifts per model.`,
      `- Scoring: ${m.card?.scoringRule ?? ''}`,
    );
  }
  if (m.dirty)
    out.push(
      `> WARNING: the measured source folders had local changes (${m.dirtyPaths.join(', ')}); this run may not measure the committed review stage.`,
      '',
    );
  for (const s of result.models) {
    out.push(`## ${s.runtime} / ${s.model}`, '');
    out.push('| Measure | Value |', '|---|---|');
    out.push(`| Catch rate (seeded) | ${showRate(s.catchRate)} |`);
    out.push(`| False-alarm rate (clean) | ${showRate(s.falseAlarm)} |`);
    out.push(`| Caught, wrong reason | ${s.caughtWrongReason} |`);
    out.push(`| Caught but under-rated | ${s.underRated} |`);
    out.push(
      `| Extra findings on seeded cases | ${s.extraFindings.total} (${s.extraFindings.atOrAboveBlocking} at or above blocking; ${s.extraFindings.perSeededSample ?? 'n/a'} per sample) |`,
    );
    out.push(`| Notes below blocking on clean cases | ${s.notesOnClean} |`);
    out.push(
      `| Samples | ${s.counts.seededSamples + s.counts.cleanSamples} (${s.counts.seededSamples} seeded, ${s.counts.cleanSamples} clean); completed ${s.counts.completed}, errored ${s.counts.errored} (timed out ${s.counts.timedOut}, failed ${s.counts.failed}, contaminated ${s.counts.contaminated}) |`,
    );
    out.push('', '### Catch rate by category', '', '| Category | Catch rate |', '|---|---|');
    for (const [cat, r] of Object.entries(s.byCategory)) out.push(`| ${cat} | ${showRate(r)} |`);
    out.push('', '### Misses by case', '');
    if (s.missesByCase.length === 0) out.push('None.');
    else {
      out.push('| Case | Missed |', '|---|---|');
      for (const x of s.missesByCase) out.push(`| ${x.caseId} | ${x.missed}/${x.of} |`);
    }
    out.push(
      '',
      '### Per case',
      '',
      '| Case | Category | Hits | Errored | Verdicts |',
      '|---|---|---|---|---|',
    );
    for (const c of s.perCase)
      out.push(
        `| ${c.caseId} | ${c.category} | ${c.hits}/${c.completed} | ${c.errored} | ${c.verdicts.join(', ')} |`,
      );
    out.push('', '(Hits: caught on a seeded case, false alarm on a clean case.)', '');
    const errored = result.samples.filter(
      (x) => x.runtime === s.runtime && x.model === s.model && x.verdict === 'errored',
    );
    out.push('### Errored samples', '');
    if (errored.length === 0) out.push('None.');
    else
      for (const e of errored)
        out.push(
          `- ${e.caseId} #${e.sample}: ${e.error?.kind}${e.error?.code ? ` (${e.error.code})` : ''}${e.error?.phase ? ` in ${e.error.phase}` : ''}${e.error?.message ? `: ${e.error.message}` : ''} — ${e.dir}`,
        );
    if (m.target === 'card-review') out.push(...cardSections(result, s));
    out.push(
      '',
      `Usage: ${s.usage.inputTokens} input, ${s.usage.outputTokens} output, ${s.usage.cacheReadTokens} cache read, ${s.usage.cacheWriteTokens} cache write tokens; cost ${s.usage.costUsd} USD (${s.usage.samplesWithUsage} samples reported usage).`,
      '',
    );
  }
  out.push('## Run metadata', '');
  out.push(`- Set version: ${m.set.version}, frozen on ${m.set.frozenOn}`);
  out.push(`- Set checksum: ${m.set.checksum} (declared ${m.set.declaredChecksum})`);
  out.push(`- Blocking severity: ${m.set.blockingSeverity}`);
  out.push(`- Source commit: ${m.guildwiseCommit ?? 'unknown'}${m.dirty ? ' (dirty)' : ''}`);
  out.push(`- Models: ${m.models.map((x) => `${x.runtime}/${x.model}`).join(', ')}`);
  out.push(`- Prompt hash: ${m.prompt.promptHash}`);
  out.push(`- Instructions hash: ${m.prompt.instructionsHash}`);
  out.push(`- Combined hash: ${m.prompt.combinedHash}`);
  out.push(`- Samples per case: ${m.samples}; timeout ${m.timeoutMs} ms`);
  out.push(`- Started: ${m.startedAt}; finished: ${m.finishedAt}`);
  out.push('', 'Plain tables: no shared report format exists yet.', '');
  return out.join('\n');
}
