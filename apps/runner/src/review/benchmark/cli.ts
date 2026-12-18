import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { PR_REVIEW_TIMEOUT_MS } from '@aom/shared';
import type { SandboxState } from '../../adapters/claude-policy.ts';
import type { RuntimeAdapter } from '../../adapters/types.ts';
import type { RunnerPaths } from '../../paths.ts';
import { compareResults, NotComparableError, renderComparison } from './compare.ts';
import { promptFingerprint } from './fingerprint.ts';
import { loadSet } from './manifest.ts';
import { type ModelSpec, planLine, runBenchmark } from './run.ts';

export const DEFAULT_SET = 'benchmarks/review-defects';

export interface RunArgs {
  set?: string;
  model?: string[];
  runtime?: string;
  samples?: string | number;
  cases?: string;
  out?: string;
  dryRun?: boolean;
  yes?: boolean;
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
  /** Test-only. */
  timeoutMs?: number;
}

export class BenchmarkRefusal extends Error {
  override name = 'BenchmarkRefusal';
}

const stamp = (d: Date) => d.toISOString().replace(/[:.]/g, '-');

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
  const runtime = args.runtime ?? 'claude-code';
  const caseIds = args.cases
    ?.split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const set = loadSet(args.set ?? DEFAULT_SET, caseIds ? { caseIds } : {});
  for (const w of set.warnings) deps.print(`warning: ${w}`);
  const specs: ModelSpec[] = [...new Set(models)].map((model) => ({ runtime, model }));
  const timeoutMs = deps.timeoutMs ?? PR_REVIEW_TIMEOUT_MS;
  deps.print(`Set ${set.manifest.name} ${set.manifest.version} (${set.checksum})`);
  deps.print(`Prompt hash ${promptFingerprint().combinedHash}`);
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
  const out = resolve(args.out ?? join(set.root, 'results', stamp(now())));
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
    now,
  });
  deps.print(`Wrote ${join(out, 'result.json')} and ${join(out, 'report.md')}`);
  return out;
}

export interface CompareArgs {
  threshold?: string | number;
  force?: boolean;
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
    const c = compareResults(read(fileA), read(fileB), { threshold, force: !!args.force });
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
