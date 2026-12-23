import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PR_REVIEW_TIMEOUT_MS, PrReviewRunPayloadSchema, type PrReviewRunResult } from '@aom/shared';
import type { SandboxState } from '../../adapters/claude-policy.ts';
import type { RuntimeAdapter } from '../../adapters/types.ts';
import type { RunnerPaths } from '../../paths.ts';
import { type BenchmarkLease, holdBenchmarkLease } from '../benchmark-lease.ts';
import { PrReviewCommands } from '../pr-review-commands.ts';
import { MemoryReviewerTokenStore } from '../reviewer-tokens.ts';
import { BASELINE_PROMPT } from './baseline-prompt.ts';
import { reviewStage } from './card-brief.ts';
import { CARD_SCORING_RULE } from './card-findings.ts';
import { type CardSampleOutcome, runCardReviewSample, sampleDir, startCardIpc } from './card-run.ts';
import {
  type CardStagedCase,
  cardOf,
  createCheckoutRoot,
  newCheckoutRootName,
  removeCheckoutRoot,
  stageCardCase,
} from './card-stage.ts';
import { classifySample, contaminationOf } from './classify.ts';
import {
  cardReviewFingerprint,
  MEASURED_PATHS_CARD,
  promptFingerprint,
  sha256,
  sourceState,
} from './fingerprint.ts';
import { whileAlive } from './keep-alive.ts';
import type { BenchSet } from './manifest.ts';
import {
  type BenchmarkResult,
  type BenchmarkTarget,
  MEASURED_PATH,
  MEASURED_PATH_CARD,
  type PromptSource,
  RESULT_SCHEMA,
  REVIEWER_INPUTS,
  REVIEWER_INPUTS_CARD,
  REVIEWER_INPUTS_CURRENT,
  renderReport,
} from './report.ts';
import {
  type BenchmarkCase,
  CATEGORY_KIND,
  type FindingClass,
  intentOf,
  isSeeded,
  kindOf,
  SEEDED_CATEGORIES,
} from './set.ts';
import { type StagedCase, stageCase, stageRoot } from './stage.ts';
import { type SampleRecord, summariseDecisions, summariseModel } from './summarise.ts';
import { rawTextOf, teeAdapter } from './tee.ts';

/** Fixed ids of the benchmark's own (never existing) project and repository: no server ever sees them. */
export const BENCH_PROJECT_ID = '00000000-0000-4000-8000-00000000b001';
export const BENCH_REPO_ID = '00000000-0000-4000-8000-00000000b002';

export interface ModelSpec {
  runtime: string;
  model: string;
}

export interface BenchmarkOptions {
  set: BenchSet;
  models: ModelSpec[];
  samples: number;
  /** The run's output folder (result.json, report.md, samples/). */
  out: string;
  /** The REAL runner paths: the reviewer sandbox masks the runner data dir, which holds the secrets. */
  paths: RunnerPaths;
  /** The runtime adapters by runtime id (production: buildAdapters). */
  adapters: Map<string, RuntimeAdapter>;
  sandboxState: (adapter: RuntimeAdapter) => SandboxState;
  log?: (line: string) => void;
  /** Test-only: a shorter time limit per review. The CLI always uses the production limit. */
  timeoutMs?: number;
  /** The source tree whose commit is recorded (default: this file's folder). */
  sourceDir?: string;
  /** Whether a subset of the cases was selected. */
  partial?: boolean;
  /** Which reviewer prompt: the current one (default) or the pinned baseline (before intent review). */
  prompt?: 'current' | 'baseline';
  now?: () => Date;
  /** Which reviewer is measured (absent: pr-review). */
  target?: BenchmarkTarget;
  /**
   * Aborting ends a card-review run: the running review is stopped, the run's checkout root is removed and the run
   * rejects with RunInterrupted; no result.json is written. The pr-review target ignores it.
   */
  signal?: AbortSignal;
}

/** A card-review run ended by its abort signal: nothing of the interrupted sample is scored, no result.json is written. */
export class RunInterrupted extends Error {
  override name = 'RunInterrupted';
  constructor() {
    super('the benchmark run was interrupted');
  }
}

/** How many review calls a run makes. */
export function plannedCalls(cases: number, models: number, samples: number): number {
  return cases * models * samples;
}

export function planLine(
  cases: number,
  models: number,
  samples: number,
  timeoutMs = PR_REVIEW_TIMEOUT_MS,
): string {
  const total = plannedCalls(cases, models, samples);
  return `${cases} cases × ${models} model${models === 1 ? '' : 's'} × ${samples} sample${samples === 1 ? '' : 's'} = ${total} review calls (timeout ${Math.round(timeoutMs / 60_000) || timeoutMs / 60_000} min each)`;
}

const write = (file: string, data: string) => writeFileSync(file, data);

/**
 * The intent fields of a case's run payload: the PR body and the linked card, read from pr.md and card.md only. The
 * baseline prompt gets none (the reviewer before intent review never saw them).
 */
export function intentPayload(
  setRoot: string,
  entry: Pick<BenchmarkCase, 'card' | 'pr'>,
  prompt: 'current' | 'baseline',
): {
  prBody?: string;
  workItem?: { source: 'card'; title: string; description: string; criteria: string[] };
} {
  if (prompt === 'baseline') return {};
  const intent = intentOf(setRoot, entry);
  return {
    // a case without pr.md (set 1.0) is a pull request with an empty description, never a host lookup
    prBody: intent.prBody ?? '',
    workItem: {
      source: 'card',
      title: intent.card.title,
      description: intent.card.description,
      criteria: intent.card.acceptanceCriteria,
    },
  };
}
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/**
 * Runs every case of the set through the production PR-review entry point (`PrReviewCommands.run`, offline replay
 * mode) for each model and sample, writes each sample's raw output and verdict as soon as it settles, then writes
 * result.json and report.md. It never posts, never contacts a server or a git host and never retries.
 */
export function runBenchmark(opts: BenchmarkOptions): Promise<BenchmarkResult> {
  // a review's time limit is an unref'd timer: without this the command can exit while a review is still pending
  return whileAlive(() => runBenchmarkInner(opts));
}

async function runBenchmarkInner(opts: BenchmarkOptions): Promise<BenchmarkResult> {
  // held for the whole run: a runner that restarts meanwhile keeps every folder the lease names (benchmark-lease.ts)
  const lease = holdBenchmarkLease(opts.paths, opts.target === 'card-review' ? 'card-review' : 'pr-review');
  try {
    if (opts.target === 'card-review') return await runCardBenchmark(opts, lease);
    return await runPrBenchmark(opts, lease);
  } finally {
    lease.release();
  }
}

async function runPrBenchmark(
  opts: BenchmarkOptions,
  lease: Pick<BenchmarkLease, 'add'>,
): Promise<BenchmarkResult> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { set } = opts;
  const timeoutMs = opts.timeoutMs ?? PR_REVIEW_TIMEOUT_MS;
  const prompt = opts.prompt ?? 'current';
  const promptSource: PromptSource =
    prompt === 'baseline' ? { label: 'baseline', commit: BASELINE_PROMPT.commit } : { label: 'current' };
  mkdirSync(opts.out, { recursive: true });

  // stage every case once (reused by every model and sample)
  const root = stageRoot(opts.paths.root, set.checksum);
  const staged = new Map<string, StagedCase>();
  for (const entry of set.manifest.cases) staged.set(entry.id, await stageCase(set, entry, root));
  const bySlug = new Map([...staged.values()].map((s) => [`github.com/bench-local/${s.opaque}`, s]));

  const tees = new Map([...opts.adapters].map(([id, a]) => [id, teeAdapter(a)]));
  const realOf = new Map([...tees].map(([id, t]) => [t.adapter, opts.adapters.get(id) as RuntimeAdapter]));
  const commands = new PrReviewCommands({
    paths: opts.paths,
    adapters: new Map([...tees].map(([id, t]) => [id, t.adapter])),
    tokens: new MemoryReviewerTokenStore(),
    forgeEnv: null,
    findRepo: async (n) => {
      const s = bySlug.get(n);
      return s ? { localPath: s.clone, remoteUrl: `https://${n}.git` } : undefined;
    },
    gitAuth: async () => ({ args: [], env: {} }),
    sandboxState: (a) => opts.sandboxState(realOf.get(a) ?? a),
    fetch: (() => {
      throw new Error('the review benchmark makes no HTTP call');
    }) as unknown as typeof fetch,
    log,
    ...(prompt === 'baseline' ? { renderers: BASELINE_PROMPT.renderers } : {}),
  });

  const samples: SampleRecord[] = [];
  for (const m of opts.models) {
    const tee = tees.get(m.runtime);
    for (const entry of set.manifest.cases) {
      const s = staged.get(entry.id) as StagedCase;
      for (let n = 1; n <= opts.samples; n++) {
        const rel = join('samples', `${m.runtime}-${m.model}`, entry.id, String(n));
        const dir = join(opts.out, rel);
        mkdirSync(dir, { recursive: true });
        const runId = randomUUID();
        // named in the lease before the review creates its run folder, tmp dir and agent folder
        lease.add({ runIds: [runId] });
        const payload = PrReviewRunPayloadSchema.parse({
          runId,
          projectId: BENCH_PROJECT_ID,
          prReviewId: randomUUID(),
          projectRepoId: BENCH_REPO_ID,
          remoteUrlNormalized: `github.com/bench-local/${s.opaque}`,
          prNumber: 1,
          baseRef: 'main',
          title: entry.title,
          reviewer: 'first',
          runtime: m.runtime,
          model: m.model,
          timeoutMs,
          offline: true,
          ...intentPayload(set.root, entry, prompt),
          replay: {
            replayId: randomUUID(),
            replayPrId: randomUUID(),
            headSha: s.headSha,
            mergeCommitSha: s.mergeCommitSha,
          },
        });
        log(`${m.runtime}/${m.model} ${entry.id} #${n}: reviewing`);
        let result: PrReviewRunResult;
        try {
          result = await commands.run(payload);
        } catch (err) {
          result = {
            outcome: 'failed',
            durationMs: 0,
            code: 'error',
            error: String(err).slice(0, 400),
            retryable: false,
          };
        }
        const capture = tee?.take(runId);
        const events = capture?.events ?? [];
        write(join(dir, 'run-result.json'), json(result));
        write(join(dir, 'final.txt'), rawTextOf(events));
        write(
          join(dir, 'events.jsonl'),
          events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''),
        );
        if (capture)
          write(
            join(dir, 'start.json'),
            json({ ...capture.start, messageSha256: sha256(capture.start.message) }),
          );
        const transcript = join(opts.paths.shiftLogs, `pr-review-${runId}.jsonl`);
        if (existsSync(transcript)) {
          try {
            renameSync(transcript, join(dir, 'transcript.jsonl'));
          } catch {
            // another filesystem: the transcript stays where the runner wrote it
          }
        }
        const contamination = contaminationOf(events, {
          setRoot: set.root,
          ...('expectedFinding' in entry ? { expectedFinding: entry.expectedFinding } : {}),
        });
        const c = classifySample(set.manifest, entry, result, contamination);
        write(
          join(dir, 'classification.json'),
          json({
            ...c,
            caseId: entry.id,
            sample: n,
            runId,
            rawRef: {
              result: 'run-result.json',
              text: 'final.txt',
              events: 'events.jsonl',
              start: 'start.json',
            },
          }),
        );
        log(`${m.runtime}/${m.model} ${entry.id} #${n}: ${c.verdict}`);
        samples.push({
          runtime: m.runtime,
          model: m.model,
          caseId: entry.id,
          category: entry.category,
          sample: n,
          runId,
          verdict: c.verdict,
          findingClasses: c.findingClasses,
          findingKinds: c.findingKinds,
          falseAlarmKinds: c.falseAlarmKinds,
          extraByKind: c.extraByKind,
          underRated: c.underRated,
          extraFindings: c.extraFindings,
          extraFindingsAtOrAboveBlocking: c.extraFindingsAtOrAboveBlocking,
          falseAlarms: c.falseAlarms,
          notes: c.notes,
          error: c.error,
          usage: result.outcome === 'completed' ? (result.usage ?? null) : null,
          dir: rel,
        });
      }
    }
  }

  const source = sourceState(opts.sourceDir ?? import.meta.dirname);
  const result: BenchmarkResult = {
    schema: RESULT_SCHEMA,
    meta: {
      target: 'pr-review',
      set: {
        root: set.root,
        name: set.manifest.name,
        version: set.manifest.version,
        frozenOn: set.manifest.frozenOn,
        checksum: set.checksum,
        declaredChecksum: set.manifest.checksum,
        blockingSeverity: set.manifest.blockingSeverity,
      },
      path: MEASURED_PATH,
      inputs: prompt === 'baseline' ? REVIEWER_INPUTS : REVIEWER_INPUTS_CURRENT,
      guildwiseCommit: source.commit,
      dirty: source.dirty,
      dirtyPaths: source.dirtyPaths,
      prompt: prompt === 'baseline' ? promptFingerprint(BASELINE_PROMPT.renderers) : promptFingerprint(),
      promptSource,
      models: opts.models,
      samples: opts.samples,
      timeoutMs,
      cases: set.manifest.cases.length,
      partial: opts.partial ?? false,
      startedAt,
      finishedAt: now().toISOString(),
    },
    models: opts.models.map((m) =>
      summariseModel(m.runtime, m.model, set.manifest.cases, samples, SEEDED_CATEGORIES, CATEGORY_KIND),
    ),
    samples,
  };
  write(join(opts.out, 'result.json'), json(result));
  write(join(opts.out, 'report.md'), renderReport(result));
  return result;
}

/** The findings of a scored sample at or above blocking that match no seeded location. */
export function falseAlarmFindingsOf(
  entry: BenchmarkCase,
  result: PrReviewRunResult,
  classes: readonly FindingClass[],
  blocking: string,
): NonNullable<SampleRecord['falseAlarmFindings']> {
  if (result.outcome !== 'completed') return [];
  const order = ['low', 'medium', 'high'];
  const atOrAbove = (sev: string) => order.indexOf(sev) >= order.indexOf(blocking);
  return result.findings
    .map((f, i) => ({ f, cls: isSeeded(entry) ? classes[i] : 'elsewhere' }))
    .filter(({ f, cls }) => cls === 'elsewhere' && atOrAbove(f.severity))
    .map(({ f }) => ({ path: f.path, line: f.line, severity: f.severity, title: f.title, kind: kindOf(f) }));
}

/**
 * The card-review target: every case runs as a card Review shift (card-run.ts) for each model and sample, and is scored
 * by the same classifier and summariser as the PR target.
 */
async function runCardBenchmark(
  opts: BenchmarkOptions,
  lease: Pick<BenchmarkLease, 'add'>,
): Promise<BenchmarkResult> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { set } = opts;
  const timeoutMs = opts.timeoutMs ?? reviewStage().maxShiftMinutes * 60_000;
  mkdirSync(opts.out, { recursive: true });

  const { signal } = opts;
  const stopIfAborted = () => {
    if (signal?.aborted) throw new RunInterrupted();
  };
  const root = stageRoot(opts.paths.root, set.checksum);
  const staged = new Map<string, { pr: StagedCase; card: CardStagedCase }>();
  for (const entry of set.manifest.cases) {
    stopIfAborted();
    const pr = await stageCase(set, entry, root);
    staged.set(entry.id, { pr, card: await stageCardCase(set, entry, pr, root) });
  }
  stopIfAborted();

  // this run's own checkout root, never the live worktrees folder; removed when the run ends, however it ends
  const rootName = newCheckoutRootName();
  lease.add({ checkoutRoots: [rootName] }); // named in the lease before the folder exists
  const checkoutRoot = createCheckoutRoot(opts.paths.root, rootName);
  const onExit = () => removeCheckoutRoot(opts.paths.root, checkoutRoot);
  process.once('exit', onExit);
  let ipc: Awaited<ReturnType<typeof startCardIpc>> | undefined;
  const samples: SampleRecord[] = [];
  try {
    ipc = await startCardIpc();
    for (const m of opts.models) {
      const adapter = opts.adapters.get(m.runtime);
      for (const entry of set.manifest.cases) {
        const s = staged.get(entry.id) as { pr: StagedCase; card: CardStagedCase };
        const card = cardOf(set, entry);
        for (let n = 1; n <= opts.samples; n++) {
          const rel = join('samples', `${m.runtime}-${m.model}`, entry.id, String(n));
          const dir = sampleDir(opts.out, rel);
          stopIfAborted();
          log(`${m.runtime}/${m.model} ${entry.id} #${n}: reviewing (card)`);
          let o: CardSampleOutcome;
          try {
            if (!adapter) throw new Error(`${m.runtime} is not set up on this workstation`);
            o = await runCardReviewSample({
              adapter,
              ipc,
              paths: opts.paths,
              lease,
              checkoutRoot,
              ...(signal ? { signal } : {}),
              runtime: m.runtime,
              model: m.model,
              card,
              staged: s.card,
              opaque: s.pr.opaque,
              dir,
              timeoutMs,
              now,
              log,
            });
          } catch (err) {
            o = {
              runId: randomUUID(),
              result: {
                outcome: 'failed',
                durationMs: 0,
                code: 'error',
                error: String(err).slice(0, 400),
                retryable: false,
              },
              events: [],
              decision: null,
              risk: null,
              noVerdict: 'error',
            };
          }
          // an interrupted sample is not a result: it is neither recorded nor classified
          stopIfAborted();
          const contamination = contaminationOf(o.events, {
            setRoot: set.root,
            ...('expectedFinding' in entry ? { expectedFinding: entry.expectedFinding } : {}),
          });
          const c = classifySample(set.manifest, entry, o.result, contamination);
          const falseAlarmFindings =
            c.verdict === 'errored'
              ? []
              : falseAlarmFindingsOf(entry, o.result, c.findingClasses, set.manifest.blockingSeverity);
          write(
            join(dir, 'classification.json'),
            json({
              ...c,
              caseId: entry.id,
              sample: n,
              runId: o.runId,
              decision: o.decision,
              risk: o.risk,
              noVerdict: o.noVerdict,
              falseAlarmFindings,
              rawRef: {
                result: 'run-result.json',
                text: 'final.txt',
                events: 'events.jsonl',
                report: 'report.json',
                findings: 'findings.json',
                brief: 'brief.json',
                instructions: 'instructions.md',
                prompt: 'prompt.md',
              },
            }),
          );
          log(`${m.runtime}/${m.model} ${entry.id} #${n}: ${c.verdict} (${o.decision ?? 'no verdict'})`);
          samples.push({
            runtime: m.runtime,
            model: m.model,
            caseId: entry.id,
            category: entry.category,
            sample: n,
            runId: o.runId,
            verdict: c.verdict,
            findingClasses: c.findingClasses,
            findingKinds: c.findingKinds,
            falseAlarmKinds: c.falseAlarmKinds,
            extraByKind: c.extraByKind,
            underRated: c.underRated,
            extraFindings: c.extraFindings,
            extraFindingsAtOrAboveBlocking: c.extraFindingsAtOrAboveBlocking,
            falseAlarms: c.falseAlarms,
            notes: c.notes,
            error: c.error,
            usage: o.result.outcome === 'completed' ? (o.result.usage ?? null) : null,
            dir: rel,
            decision: o.decision,
            risk: o.risk,
            falseAlarmFindings,
          });
        }
      }
    }
  } finally {
    try {
      await ipc?.stop();
    } finally {
      removeCheckoutRoot(opts.paths.root, checkoutRoot);
      process.removeListener('exit', onExit);
    }
  }

  const source = sourceState(opts.sourceDir ?? import.meta.dirname, MEASURED_PATHS_CARD);
  const result: BenchmarkResult = {
    schema: RESULT_SCHEMA,
    meta: {
      target: 'card-review',
      card: {
        scoringRule: CARD_SCORING_RULE,
        expectedFindings: Object.fromEntries(
          set.manifest.cases.flatMap((e) => (isSeeded(e) ? [[e.id, e.expectedFinding]] : [])),
        ),
      },
      set: {
        root: set.root,
        name: set.manifest.name,
        version: set.manifest.version,
        frozenOn: set.manifest.frozenOn,
        checksum: set.checksum,
        declaredChecksum: set.manifest.checksum,
        blockingSeverity: set.manifest.blockingSeverity,
      },
      path: MEASURED_PATH_CARD,
      inputs: REVIEWER_INPUTS_CARD,
      guildwiseCommit: source.commit,
      dirty: source.dirty,
      dirtyPaths: source.dirtyPaths,
      prompt: cardReviewFingerprint(),
      promptSource: { label: 'current' },
      models: opts.models,
      samples: opts.samples,
      timeoutMs,
      cases: set.manifest.cases.length,
      partial: opts.partial ?? false,
      startedAt,
      finishedAt: now().toISOString(),
    },
    models: opts.models.map((m) => {
      const summary = summariseModel(
        m.runtime,
        m.model,
        set.manifest.cases,
        samples,
        SEEDED_CATEGORIES,
        CATEGORY_KIND,
      );
      const decisions = summariseDecisions(m.runtime, m.model, samples);
      return decisions ? { ...summary, decisions } : summary;
    }),
    samples,
  };
  write(join(opts.out, 'result.json'), json(result));
  write(join(opts.out, 'report.md'), renderReport(result));
  return result;
}
