import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { backendDef, MODEL_CHOICES, PR_REVIEW_TIMEOUT_MS, splitBackendModel } from '@aom/shared';
import type { SandboxState } from '../../adapters/claude-policy.ts';
import type { RuntimeAdapter } from '../../adapters/types.ts';
import type { RunnerPaths } from '../../paths.ts';
import { BASELINE_PROMPT } from './baseline-prompt.ts';
import { reviewStage } from './card-brief.ts';
import { compareResults, NotComparableError, renderComparison } from './compare.ts';
import { cardReviewFingerprint, promptFingerprint } from './fingerprint.ts';
import { DEFAULT_SET, findDefaultSet, loadSet } from './manifest.ts';
import { BENCHMARK_TARGETS, type BenchmarkTarget } from './report.ts';
import { type ModelSpec, planLine, runBenchmark } from './run.ts';

export { DEFAULT_SET };

/**
 * A warning when a model id is not one the runtime is known to accept (MODEL_CHOICES, a Claude Code backend model such as
 * `bedrock:<id>`, or a full `claude-*` id), or null. Only a warning: a workstation can serve more ids than the built-ins.
 */
export function unknownModelWarning(runtime: string, model: string): string | null {
  const known = MODEL_CHOICES[runtime];
  if (!known) return null;
  if (known.some((m) => m.id === model)) return null;
  if (runtime === 'claude-code') {
    if (/^claude-/.test(model)) return null;
    const b = splitBackendModel(model);
    if (b) {
      const models = backendDef(b.backend)?.models ?? [];
      if (models.length === 0 || models.some((m) => m.id === b.model)) return null;
    }
  }
  return `model "${model}" is not a known ${runtime} model (known: ${known.map((m) => m.id).join(', ')}); a typo makes every sample fail`;
}

export interface RunArgs {
  set?: string;
  model?: string[];
  runtime?: string;
  samples?: string | number;
  cases?: string;
  out?: string;
  dryRun?: boolean;
  yes?: boolean;
  /** pr-review (default) or card-review. */
  target?: string;
  /** `current` (default) or `baseline`: the pinned prompt from before intent review. */
  prompt?: string;
}

/** What the run command needs from the machine; production builds the real runner adapters. */
export interface RunDeps {
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  print: (line: string) => void;
  confirm: (question: string) => Promise<boolean>;
  /** The runner's real paths and adapters (built only after the plan is accepted). */
  runtime: () => Promise<{
    paths: RunnerPaths;
    adapters: Map<string, RuntimeAdapter>;
    sandboxState: (a: RuntimeAdapter) => SandboxState;
  }>;
  now?: () => Date;
  /** Where the default set is looked up first (default: the working directory). */
  cwd?: string;
  /** Test-only. */
  timeoutMs?: number;
  /** Where SIGINT/SIGTERM are heard during a card-review run (default: the process). */
  signals?: Pick<NodeJS.EventEmitter, 'on' | 'removeListener'>;
  /** Quits at once on a second signal (default: process.exit). */
  exit?: (code: number) => void;
}

export class BenchmarkRefusal extends Error {
  override name = 'BenchmarkRefusal';
}

/** A card-review run stopped by Ctrl-C or SIGTERM. */
export class BenchmarkInterrupted extends BenchmarkRefusal {
  override name = 'BenchmarkInterrupted';
}

const INTERRUPT_SIGNALS = { SIGINT: 130, SIGTERM: 143 } as const;

const stamp = (d: Date) => d.toISOString().replace(/[:.]/g, '-');

/** The default output folder: `<set>/results/<UTC stamp>` (the set's .gitignore keeps results out of git). */
export const defaultOutDir = (setRoot: string, at: Date): string => join(setRoot, 'results', stamp(at));

/**
 * `review-benchmark run`: refuses in CI and without an explicit model, checks the set's checksum, prints the number of
 * review calls and asks before any model is called. Returns the output folder (or null for a dry run).
 */
export async function reviewBenchmarkRun(args: RunArgs, deps: RunDeps): Promise<string | null> {
  if (deps.env.CI) throw new BenchmarkRefusal('the review benchmark never runs in CI (CI is set)');
  const models = (args.model ?? []).map((m) => m.trim()).filter(Boolean);
  if (models.length === 0)
    throw new BenchmarkRefusal('name the reviewer model(s) with --model; there is no default model');
  const samples = Number(args.samples ?? 3);
  if (!Number.isInteger(samples) || samples < 1 || samples > 20)
    throw new BenchmarkRefusal('--samples must be a whole number from 1 to 20');
  const target = (args.target ?? 'pr-review').trim() as BenchmarkTarget;
  if (!BENCHMARK_TARGETS.includes(target))
    throw new BenchmarkRefusal('--target must be pr-review or card-review');
  const prompt = args.prompt ?? 'current';
  if (prompt !== 'current' && prompt !== 'baseline')
    throw new BenchmarkRefusal('--prompt must be current or baseline');
  if (target === 'card-review' && prompt !== 'current')
    throw new BenchmarkRefusal(
      '--prompt baseline is a PR-review prompt; the card-review target has no baseline',
    );
  const runtime = args.runtime ?? 'claude-code';
  const caseIds = args.cases
    ?.split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const setDir =
    args.set ??
    findDefaultSet([deps.cwd ?? process.cwd(), dirname(fileURLToPath(import.meta.url))]) ??
    resolve(deps.cwd ?? process.cwd(), DEFAULT_SET);
  const set = loadSet(setDir, caseIds ? { caseIds } : {});
  for (const w of set.warnings) deps.print(`warning: ${w}`);
  const specs: ModelSpec[] = [...new Set(models)].map((model) => ({ runtime, model }));
  for (const s of specs) {
    const w = unknownModelWarning(s.runtime, s.model);
    if (w) deps.print(`warning: ${w}`);
  }
  const card = target === 'card-review';
  const timeoutMs = deps.timeoutMs ?? (card ? reviewStage().maxShiftMinutes * 60_000 : PR_REVIEW_TIMEOUT_MS);
  deps.print(`Set ${set.manifest.name} ${set.manifest.version} (${set.checksum})`);
  if (card) {
    deps.print(`Target: ${target}`);
    deps.print(`Prompt hash ${cardReviewFingerprint().combinedHash}`);
  } else if (prompt === 'baseline')
    deps.print(
      `Prompt baseline (commit ${BASELINE_PROMPT.commit}), hash ${promptFingerprint(BASELINE_PROMPT.renderers).combinedHash}`,
    );
  else deps.print(`Prompt current, hash ${promptFingerprint().combinedHash}`);
  deps.print(`Models: ${specs.map((s) => `${s.runtime}/${s.model}`).join(', ')}`);
  deps.print(planLine(set.manifest.cases.length, specs.length, samples, timeoutMs));
  if (args.dryRun) return null;
  if (!args.yes) {
    if (!deps.isTTY) throw new BenchmarkRefusal('not a terminal: pass --yes to start the review calls');
    if (!(await deps.confirm('Start these review calls? [y/N] '))) throw new BenchmarkRefusal('not started');
  }
  const rt = await deps.runtime();
  for (const s of specs) {
    const adapter = rt.adapters.get(s.runtime);
    if (!adapter) throw new BenchmarkRefusal(`${s.runtime} is not set up on this workstation`);
    const sb = rt.sandboxState(adapter);
    if (sb.state !== 'enforced')
      throw new BenchmarkRefusal(`the reviewer sandbox is not enforced here (${sb.state}: ${sb.reason})`);
    const gate = adapter.accountGate?.('main');
    if (gate && gate.state !== 'ok')
      throw new BenchmarkRefusal(`the ${s.runtime} account is not available (${gate.state})`);
  }
  const now = deps.now ?? (() => new Date());
  const out = resolve(args.out ?? defaultOutDir(set.root, now()));
  // card-review only: the first signal stops the running review so the run removes its checkouts; a second quits
  const ac = card ? new AbortController() : null;
  const signals = deps.signals ?? process;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const handlers = ac
    ? (Object.keys(INTERRUPT_SIGNALS) as (keyof typeof INTERRUPT_SIGNALS)[]).map((name) => {
        const handler = () => {
          if (ac.signal.aborted) {
            exit(INTERRUPT_SIGNALS[name]);
            return;
          }
          deps.print(
            "Interrupted: stopping the running review and removing this run's checkouts (press Ctrl-C again to quit at once)",
          );
          ac.abort();
        };
        signals.on(name, handler);
        return { name, handler };
      })
    : [];
  try {
    await runBenchmark({
      set,
      models: specs,
      samples,
      out,
      paths: rt.paths,
      adapters: rt.adapters,
      sandboxState: rt.sandboxState,
      log: deps.print,
      timeoutMs,
      partial: !!caseIds?.length,
      prompt,
      now,
      ...(card ? { target } : {}),
      ...(ac ? { signal: ac.signal } : {}),
    });
  } catch (err) {
    if (ac?.signal.aborted)
      throw new BenchmarkInterrupted(
        `interrupted: no result.json written; sample folders written so far are kept in ${out}`,
      );
    throw err;
  } finally {
    for (const h of handlers) signals.removeListener(h.name, h.handler);
  }
  deps.print(`Wrote ${join(out, 'result.json')} and ${join(out, 'report.md')}`);
  return out;
}

export interface CompareArgs {
  threshold?: string | number;
  force?: boolean;
  /** Compare two prompts on the same set (the prompt hashes may differ). */
  prompts?: boolean;
  out?: string;
}

/** `review-benchmark compare a.json b.json`: exit code 2 when the runs are not comparable (unless --force). */
export function reviewBenchmarkCompare(
  fileA: string,
  fileB: string,
  args: CompareArgs,
  print: (line: string) => void,
): number {
  const read = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as unknown;
  const threshold = Number(args.threshold ?? 15);
  try {
    const c = compareResults(read(fileA), read(fileB), {
      threshold,
      force: !!args.force,
      prompts: !!args.prompts,
    });
    const md = renderComparison(c, { a: fileA, b: fileB });
    if (args.out) {
      mkdirSync(args.out, { recursive: true });
      writeFileSync(join(args.out, 'compare.json'), `${JSON.stringify(c, null, 2)}\n`);
      writeFileSync(join(args.out, 'compare.md'), md);
    }
    print(md);
    return 0;
  } catch (err) {
    if (err instanceof NotComparableError) {
      print(
        `Refused: ${err.message}. Use --force to compare anyway (the output is then marked NOT COMPARABLE).`,
      );
      return 2;
    }
    throw err;
  }
}

/** A y/N question on the terminal. */
export async function askYes(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}
