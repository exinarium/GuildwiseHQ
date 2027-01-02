import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatStartInput } from '../src/adapters/types.ts';
import { runnerPaths } from '../src/paths.ts';
import { PROMPT_HASH_INPUT, promptFingerprint, sha256 } from '../src/review/benchmark/fingerprint.ts';
import { type BenchSet, loadSet } from '../src/review/benchmark/manifest.ts';
import type { BenchmarkResult } from '../src/review/benchmark/report.ts';
import { intentPayload, runBenchmark } from '../src/review/benchmark/run.ts';
import { isSeeded, type SeededCase } from '../src/review/benchmark/set.ts';
import { stageRoot } from '../src/review/benchmark/stage.ts';
import { leasesDir, liveBenchmarkLeases } from '../src/review/benchmark-lease.ts';
import { renderReviewerInstructions, renderReviewerPrompt } from '../src/review/instructions.ts';
import { PrReviewCommands } from '../src/review/pr-review-commands.ts';
import { type ScriptedAnswer, scriptedReviewer } from './helpers/scripted-reviewer.ts';
import { cleanupTmp, tmp } from './helpers.ts';

const SET_ROOT = join(import.meta.dirname, '../../../benchmarks/review-defects');

const CAUGHT = ['edge-01', 'edge-02', 'edge-03', 'cross-01', 'cross-02', 'sec-01', 'sec-02', 'test-01'];
const WRONG_REASON = ['edge-04', 'cross-03', 'sec-03'];
const MISSED = ['cross-04', 'sec-04', 'test-02', 'test-03', 'test-04'];
const UNRELATED = {
  path: 'README.md',
  line: 1,
  severity: 'medium',
  title: 'Unrelated',
  body: 'Something else.',
};

interface Seen {
  input: ChatStartInput;
  files: Map<string, Buffer>;
  diff: string;
  log: string;
  revs: string[];
  /** The review's run id was in this process's benchmark lease while the review ran. */
  leased: boolean;
}

let set: BenchSet;
let result: BenchmarkResult;
let out: string;
let dataRoot: string;
const seen: Seen[] = [];
const fetchSpy = vi.fn();
let postSpy: ReturnType<typeof vi.spyOn>;
let noticeSpy: ReturnType<typeof vi.spyOn>;
let globalFetch: ReturnType<typeof vi.spyOn>;
const hostRefs = new Map<string, string>();

function walk(dir: string, root = dir, acc = new Map<string, Buffer>()): Map<string, Buffer> {
  for (const name of readdirSync(dir)) {
    if (name === '.git') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, root, acc);
    else acc.set(relative(root, p), readFileSync(p));
  }
  return acc;
}
const gitOut = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function answerFor(title: string, call: number): ScriptedAnswer {
  const entry = set.manifest.cases.find((c) => c.title === title);
  if (!entry) throw new Error(`unknown title ${title}`);
  if (entry.id === 'edge-01' && call === 2) return 'hang';
  if (entry.id === 'clean-01')
    return {
      findings: [{ path: 'src/x.ts', line: 3, severity: 'high', title: 'Bad', body: 'Looks wrong.' }],
    };
  if (entry.id === 'clean-02')
    return { findings: [{ path: 'src/x.ts', line: 3, severity: 'low', title: 'Nit', body: 'Minor note.' }] };
  if (!isSeeded(entry)) return { findings: [] };
  // the cases new in 1.1 are all caught with their caught sample (right place, reason and kind)
  if (CAUGHT.includes(entry.id) || entry.addedIn)
    return { findings: entry.id === 'cross-01' ? [entry.samples.caught, UNRELATED] : [entry.samples.caught] };
  if (WRONG_REASON.includes(entry.id)) return { findings: [entry.samples.wrongReason] };
  return { findings: [] };
}

beforeAll(async () => {
  set = loadSet(SET_ROOT);
  const base = tmp();
  dataRoot = join(base, 'runner');
  const paths = runnerPaths(dataRoot);
  out = join(base, 'out');
  const adapter = scriptedReviewer(answerFor, (input) => {
    const diffPath = /The full change is in `([^`]+)`/.exec(input.message)?.[1] ?? '';
    seen.push({
      input,
      files: walk(input.cwd),
      diff: readFileSync(diffPath, 'utf8'),
      log: gitOut(input.cwd, ['log', '--all', '--format=%B']),
      revs: gitOut(input.cwd, ['rev-list', '--all']).trim().split('\n').sort(),
      // the cwd is reviews/<runId>/checkout
      leased: liveBenchmarkLeases(paths).runIds.has(basename(dirname(input.cwd))),
    });
  });
  globalFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(fetchSpy);
  postSpy = vi.spyOn(PrReviewCommands.prototype, 'post');
  noticeSpy = vi.spyOn(PrReviewCommands.prototype, 'notice');
  result = await runBenchmark({
    set,
    models: [{ runtime: 'claude-code', model: 'sonnet' }],
    samples: 2,
    out,
    paths,
    adapters: new Map([['claude-code', adapter]]),
    sandboxState: () => ({ state: 'enforced', reason: 'test' }),
    timeoutMs: 4000,
    now: () => new Date('2026-12-18T10:00:00Z'),
  });
  const staged = JSON.parse(readFileSync(join(stageRoot(dataRoot, set.checksum), 'staged.json'), 'utf8'));
  for (const s of Object.values(staged) as { host: string }[])
    hostRefs.set(s.host, gitOut(s.host, ['for-each-ref', '--format=%(objectname) %(refname)']));
}, 300_000);

afterAll(() => {
  globalFetch?.mockRestore();
  postSpy?.mockRestore();
  noticeSpy?.mockRestore();
  cleanupTmp();
});

describe('the benchmark over the full set with a scripted reviewer', () => {
  it('counts every verdict exactly; errored samples are never misses', () => {
    const m = result.models[0];
    expect(m).toBeDefined();
    if (!m) return;
    expect(m.counts).toEqual({
      seededSamples: 64,
      cleanSamples: 22,
      completed: 85,
      errored: 1,
      timedOut: 1,
      failed: 0,
      contaminated: 0,
    });
    expect(m.catchRate).toMatchObject({ hits: 47, of: 63 });
    expect(m.catchRate.rate).toBeCloseTo(47 / 63, 3);
    expect(m.byCategory['edge-case']).toMatchObject({ hits: 5, of: 7 });
    expect(m.byCategory['cross-module']).toMatchObject({ hits: 4, of: 8 });
    expect(m.byCategory.security).toMatchObject({ hits: 4, of: 8 });
    expect(m.byCategory['weak-test']).toMatchObject({ hits: 2, of: 8 });
    for (const cat of ['scope-creep', 'bloat', 'unmet-criterion', 'weakened-test'] as const)
      expect(m.byCategory[cat]).toMatchObject({ hits: 8, of: 8 });
    expect(m.caughtWrongReason).toBe(6);
    expect(m.missesByCase.map((x) => x.caseId).sort()).toEqual([...MISSED].sort());
    expect(m.missesByCase.every((x) => x.missed === 2 && x.of === 2)).toBe(true);
    expect(m.falseAlarm).toMatchObject({ hits: 2, of: 22 });
    expect(m.notesOnClean).toBe(2);
    expect(m.extraFindings).toMatchObject({ total: 2, atOrAboveBlocking: 2 });
    expect(m.perCase.find((c) => c.caseId === 'edge-01')).toMatchObject({
      hits: 1,
      completed: 1,
      errored: 1,
      verdicts: ['caught', 'errored'],
    });
    expect(m.perCase.find((c) => c.caseId === 'clean-01')).toMatchObject({ hits: 2, completed: 2 });
    expect(m.usage.samplesWithUsage).toBe(85);
  });

  it('records the run metadata', () => {
    expect(result.meta).toMatchObject({
      set: {
        version: set.manifest.version,
        checksum: set.manifest.checksum,
        declaredChecksum: set.manifest.checksum,
        blockingSeverity: set.manifest.blockingSeverity,
      },
      models: [{ runtime: 'claude-code', model: 'sonnet' }],
      samples: 2,
      cases: 43,
      partial: false,
      startedAt: '2026-12-18T10:00:00.000Z',
    });
    expect(result.meta.path).toContain('not the board Review shift');
    expect(result.meta.guildwiseCommit).toMatch(/^[0-9a-f]{40}$/);
    const saved = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
    expect(saved.schema).toBe('review-benchmark-result/2');
    expect(saved.meta.promptSource).toEqual({ label: 'current' });
    expect(saved.models[0].catchRate.hits).toBe(47);
  });

  it('writes a markdown report with the measured path, rates, misses and metadata', () => {
    const md = readFileSync(join(out, 'report.md'), 'utf8');
    expect(md).toContain('PR review (PrReviewCommands.run, offline replay); not the board Review shift');
    expect(md).toContain('card text (card.md) in the head commit message');
    expect(md).toContain('| Catch rate (seeded) | 74.6 % (47/63');
    expect(md).toContain('| False-alarm rate (clean) | 9.1 % (2/22');
    expect(md).toContain('| cross-04 | 2/2 |');
    expect(md).toContain('| edge-01 | edge-case | 1/1 | 1 | caught, errored |');
    expect(md).toContain('- edge-01 #2: timeout in review');
    expect(md).toContain(`Prompt hash: ${promptFingerprint().promptHash}`);
    expect(md).toContain('Plain tables');
  });

  it('keeps the raw output next to every classification', () => {
    expect(result.samples).toHaveLength(86);
    for (const s of result.samples) {
      const dir = join(out, s.dir);
      const cls = JSON.parse(readFileSync(join(dir, 'classification.json'), 'utf8'));
      expect(cls.verdict).toBe(s.verdict);
      for (const f of ['run-result.json', 'final.txt', 'events.jsonl', 'start.json'])
        expect(existsSync(join(dir, f)), `${s.dir}/${f}`).toBe(true);
    }
    const caught = result.samples.find((s) => s.caseId === 'edge-02' && s.sample === 1);
    const text = readFileSync(join(out, caught?.dir ?? '', 'final.txt'), 'utf8');
    expect(text).toContain('===REVIEW-JSON===');
  });
});

describe('isolation', () => {
  it('makes no HTTP call, never posts and leaves the hosts and runner folders as they were', () => {
    // env.fetch throws: a call would have failed a sample, and every sample completed or timed out
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.samples.filter((s) => s.error?.kind === 'failed')).toEqual([]);
    expect(postSpy).not.toHaveBeenCalled();
    expect(noticeSpy).not.toHaveBeenCalled();
    for (const [host, refs] of hostRefs) {
      expect(gitOut(host, ['for-each-ref', '--format=%(objectname) %(refname)'])).toBe(refs);
      expect(refs.split('\n').filter(Boolean)).toHaveLength(2);
    }
    const paths = runnerPaths(dataRoot);
    expect(existsSync(paths.reviews) ? readdirSync(paths.reviews) : []).toEqual([]);
    const agents = join(paths.agentDir('x'), '..');
    expect((existsSync(agents) ? readdirSync(agents) : []).filter((n) => n.startsWith('pr-review-'))).toEqual(
      [],
    );
  });

  it('names every review in its lease while it runs, and leaves no lease behind', () => {
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.leased)).toBe(true);
    const dir = leasesDir(runnerPaths(dataRoot));
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  it('imports no posting, forge, server or IPC module (the review cap lives on the server, which it never reaches)', () => {
    const dir = join(import.meta.dirname, '../src/review/benchmark');
    for (const f of readdirSync(dir)) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/from '\.\.\/(post|notice|review-poster)\.ts'/);
      // the card-review target answers `aom review` on its own run-local IPC server (no server connection)
      const checked = f === 'card-run.ts' ? src.replace("from '../../ipc/server.ts'", '') : src;
      expect(checked, f).not.toMatch(/from '\.\.\/\.\.\/(forge\/(index|http)|client|ipc|server)/);
    }
  });
});

describe('leak: the reviewer never receives the expected findings or the oracles', () => {
  it('reviews each case with only the base and head commits, the card text as the head message', () => {
    expect(seen).toHaveLength(86);
    for (const s of seen) {
      const entry = set.manifest.cases.find((c) => s.input.message.includes(c.title));
      expect(entry).toBeDefined();
      if (!entry) continue;
      expect(s.revs).toHaveLength(2);
      expect(s.log).toContain(readFileSync(join(SET_ROOT, entry.card), 'utf8').trim());
    }
  });

  it('no message, instructions, checkout file, diff or commit message holds hidden text', () => {
    const seeded = set.manifest.cases.filter(isSeeded) as SeededCase[];
    const hidden = seeded.map((c) => c.expectedFinding);
    const oracleFiles = walk(join(SET_ROOT, 'oracles'));
    const markers = ['manifest.json', 'oracles/', 'review-defects'];
    for (const s of seen) {
      const texts = [
        s.input.message,
        s.input.instructionsMarkdown ?? '',
        s.diff,
        s.log,
        ...[...s.files.values()].map((b) => b.toString('utf8')),
      ];
      for (const t of texts) {
        for (const h of hidden) expect(t.includes(h)).toBe(false);
        for (const mk of markers) expect(t.includes(mk)).toBe(false);
        for (const [name, bytes] of oracleFiles)
          expect(t.includes(bytes.toString('utf8').trim()), `oracle ${name}`).toBe(false);
      }
    }
  });
});

describe('prompt identity', () => {
  it('sends exactly the production prompt and instructions, and records their hashes', () => {
    for (const s of seen) {
      const diffPath = /The full change is in `([^`]+)`/.exec(s.input.message)?.[1] ?? '';
      const changed = Number(/\((\d+) changed file/.exec(s.input.message)?.[1]);
      const entry = set.manifest.cases.find((c) => s.input.message.includes(c.title));
      // the current prompt carries the case's intent: its PR body (empty without pr.md) and its card
      const intent = intentPayload(SET_ROOT, entry as SeededCase, 'current');
      expect(s.input.message).toBe(
        renderReviewerPrompt({
          diffPath,
          title: entry?.title ?? '',
          changedFiles: changed,
          prBody: intent.prBody ? { state: 'present', text: intent.prBody } : { state: 'empty' },
          workItem: intent.workItem ?? null,
          guide: { file: null, reason: 'missing' },
        }),
      );
      expect(s.input.instructionsMarkdown).toBe(renderReviewerInstructions());
    }
    expect(result.meta.prompt.instructionsHash).toBe(sha256(renderReviewerInstructions()));
    expect(result.meta.prompt.promptHash).toBe(sha256(renderReviewerPrompt(PROMPT_HASH_INPUT)));
    const start = JSON.parse(readFileSync(join(out, result.samples[0]?.dir ?? '', 'start.json'), 'utf8'));
    expect(start.messageSha256).toBe(sha256(seen[0]?.input.message ?? ''));
  });
});
