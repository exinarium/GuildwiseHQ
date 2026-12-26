import { z } from 'zod';
import type { PromptFingerprint } from './fingerprint.ts';
import type { ModelSummary, Rate, SampleRecord } from './summarise.ts';

export const RESULT_SCHEMA = 'review-benchmark-result/2';
/** The result schemas `compare` reads: /1 (before finding kinds) and /2. */
export const READABLE_RESULT_SCHEMAS = ['review-benchmark-result/1', RESULT_SCHEMA] as const;

export const MEASURED_PATH = 'PR review (PrReviewCommands.run, offline replay); not the board Review shift';
export const REVIEWER_INPUTS =
  'title + diff + read-only checkout; card text (card.md) in the head commit message';
/** What the reviewer sees with the current prompt: the baseline inputs plus the intent context. */
export const REVIEWER_INPUTS_CURRENT = `${REVIEWER_INPUTS}; plus the PR body (pr.md, when the case has one) and the linked card (card.md) as untrusted intent context; no CLAUDE.md`;

/** Which prompt a run used: the current production prompt, or a pinned earlier one. */
export type PromptSource = { label: 'current' } | { label: 'baseline'; commit: string };

/** How set 1.0 cases are scored: stated in every report. */
export const KIND_RULE =
  'A finding is caught only when its place, its reason and its kind match; set 1.0 cases (no addedIn) accept any kind, and a finding without a kind counts as a defect.';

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
  /** Absent in /1 results: the current prompt. */
  promptSource?: PromptSource;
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
  schema: z.enum(READABLE_RESULT_SCHEMAS),
  meta: z.looseObject({
    set: z.looseObject({ version: z.string(), checksum: z.string() }),
    prompt: z.looseObject({ promptHash: z.string(), instructionsHash: z.string() }),
    promptSource: z
      .union([
        z.object({ label: z.literal('current') }),
        z.object({ label: z.literal('baseline'), commit: z.string() }),
      ])
      .optional(),
    samples: z.number(),
  }),
  models: z.array(
    z.looseObject({
      runtime: z.string(),
      model: z.string(),
      catchRate: RateSchema,
      byCategory: z.record(z.string(), RateSchema),
      bySubset: z
        .record(z.string(), z.looseObject({ catchRate: RateSchema, falseAlarm: RateSchema }))
        .optional(),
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
  const misses = mine.filter(
    (x) => x.verdict === 'missed' || x.verdict === 'caught-wrong-reason' || x.verdict === 'caught-wrong-kind',
  );
  if (misses.length === 0) out.push('None.');
  else {
    out.push(
      '| Case | Sample | Category | Expected kind | Verdict | Decision | Expected finding |',
      '|---|---|---|---|---|---|---|',
    );
    for (const x of misses)
      out.push(
        `| ${x.caseId} | ${x.sample} | ${x.category} | ${s.byCategoryDetail?.[x.category]?.expectedKind ?? 'any'} | ${x.verdict} | ${x.decision ?? 'none'} | ${cell(result.meta.card?.expectedFindings[x.caseId] ?? '')} |`,
      );
  }
  out.push('', '### False alarms', '');
  const alarms = mine.flatMap((x) => (x.falseAlarmFindings ?? []).map((f) => ({ x, f })));
  if (alarms.length === 0) out.push('None.');
  else {
    out.push('| Case | Sample | Severity | Kind | Location | Title |', '|---|---|---|---|---|---|');
    for (const { x, f } of alarms)
      out.push(
        `| ${x.caseId} | ${x.sample} | ${f.severity} | ${f.kind ?? 'defect'} | ${f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : '(no file)'} | ${cell(f.title)} |`,
      );
  }
  return out;
}

const SUBSET_LABEL: Record<string, string> = {
  '1.0.0': 'Set 1.0 (cases of 1.0.0)',
  '1.1.0-new': 'New in 1.1.0',
  all: 'All cases',
};

export function promptLabel(source: PromptSource | undefined): string {
  return source?.label === 'baseline' ? `baseline (commit ${source.commit})` : 'current';
}

/** The human-readable report: header (what is measured), then one section per model, then the metadata. */
export function renderReport(result: BenchmarkResult): string {
  const m = result.meta;
  const out: string[] = [
    '# Seeded-defect review benchmark',
    '',
    `- Measures: ${m.path}.`,
    `- The reviewer sees: ${m.inputs}.`,
    `- Prompt: ${promptLabel(m.promptSource)} (${m.prompt.combinedHash}).`,
    `- ${KIND_RULE}`,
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
    out.push(`| Caught, wrong kind | ${s.caughtWrongKind ?? 0} |`);
    out.push(`| Caught, wrong reason | ${s.caughtWrongReason} |`);
    out.push(`| Caught but under-rated | ${s.underRated} |`);
    out.push(
      `| Extra findings on seeded cases | ${s.extraFindings.total} (${s.extraFindings.atOrAboveBlocking} at or above blocking; ${s.extraFindings.perSeededSample ?? 'n/a'} per sample) |`,
    );
    out.push(`| Notes below blocking on clean cases | ${s.notesOnClean} |`);
    out.push(
      `| Samples | ${s.counts.seededSamples + s.counts.cleanSamples} (${s.counts.seededSamples} seeded, ${s.counts.cleanSamples} clean); completed ${s.counts.completed}, errored ${s.counts.errored} (timed out ${s.counts.timedOut}, failed ${s.counts.failed}, contaminated ${s.counts.contaminated}) |`,
    );
    out.push(
      '',
      '### Catch rate by category',
      '',
      '| Category | Expected kind | Catch rate | Wrong kind | Wrong reason | Missed |',
      '|---|---|---|---|---|---|',
    );
    for (const [cat, r] of Object.entries(s.byCategory)) {
      const d = s.byCategoryDetail?.[cat];
      out.push(
        `| ${cat} | ${d?.expectedKind ?? 'any'} | ${showRate(r)} | ${d?.caughtWrongKind ?? 0} | ${d?.caughtWrongReason ?? 0} | ${d?.missed ?? 0} |`,
      );
    }
    if (s.bySubset) {
      out.push('', '### By set', '', '| Cases | Catch rate | False alarms |', '|---|---|---|');
      for (const [k, v] of Object.entries(s.bySubset))
        out.push(`| ${SUBSET_LABEL[k] ?? k} | ${showRate(v.catchRate)} | ${showRate(v.falseAlarm)} |`);
    }
    if (s.falseAlarmByKind) {
      out.push(
        '',
        '### Clean cases by finding kind',
        '',
        '| Kind | False alarms (blocking) | Findings, all cases |',
        '|---|---|---|',
      );
      for (const [k, r] of Object.entries(s.falseAlarmByKind))
        out.push(`| ${k} | ${showRate(r)} | ${s.kindMix?.[k as keyof typeof s.kindMix] ?? 0} |`);
      if (s.cleanWithAnyFinding)
        out.push('', `Clean samples with any finding (any severity): ${showRate(s.cleanWithAnyFinding)}.`);
    }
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
  out.push(`- Prompt: ${promptLabel(m.promptSource)}`);
  out.push(`- Prompt hash: ${m.prompt.promptHash}`);
  out.push(`- Instructions hash: ${m.prompt.instructionsHash}`);
  out.push(`- Combined hash: ${m.prompt.combinedHash}`);
  out.push(`- Samples per case: ${m.samples}; timeout ${m.timeoutMs} ms`);
  out.push(`- Started: ${m.startedAt}; finished: ${m.finishedAt}`);
  out.push('', 'Plain tables: no shared report format exists yet.', '');
  return out.join('\n');
}
