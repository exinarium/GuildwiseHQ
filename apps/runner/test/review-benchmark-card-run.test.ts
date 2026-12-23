import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IpcServer } from '../src/ipc/server.ts';
import { type RunnerPaths, runnerPaths } from '../src/paths.ts';
import type { ParsedCard } from '../src/review/benchmark/card-brief.ts';
import { runCardReviewSample } from '../src/review/benchmark/card-run.ts';
import {
  type CardStagedCase,
  cardCheckoutPath,
  cardRemoteOf,
  createCheckoutRoot,
} from '../src/review/benchmark/card-stage.ts';
import { CHECKLIST_REQUIRED } from '../src/shifts/review-report-rules.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';

cleanupTmp();

const OPAQUE = 'a1b2c3d4e5f6';
const CARD: ParsedCard = {
  title: 'Split an amount into equal parts',
  description: 'Add a helper that splits a total into n parts.',
  criteria: ['The parts add up to the total.'],
};

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  });

/** A small card host: main = base commit, the card branch = one commit on top. */
function makeStaged(): CardStagedCase {
  const dir = tmp('aom-card-run-');
  const seed = join(dir, 'seed');
  mkdirSync(join(seed, 'src'), { recursive: true });
  git(seed, ['init', '-q', '-b', 'main']);
  writeFileSync(join(seed, 'src/split.ts'), 'export const x = 1;\n');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-q', '-m', 'base']);
  const baseSha = git(seed, ['rev-parse', 'HEAD']).trim();
  const branch = 'shop/shop-101-split';
  git(seed, ['checkout', '-q', '-b', branch]);
  writeFileSync(
    join(seed, 'src/split.ts'),
    'export const x = 1;\nexport const split = (t: number, n: number) => Array(n).fill(Math.floor(t / n));\n',
  );
  git(seed, ['commit', '-q', '-am', 'split']);
  const headSha = git(seed, ['rev-parse', 'HEAD']).trim();
  const host = join(dir, 'card-host.git');
  git(dir, ['init', '-q', '--bare', host]);
  git(seed, ['push', '-q', host, 'main', branch]);
  return {
    caseId: 'x',
    host,
    ref: 'SHOP-101',
    branch,
    baseSha,
    headSha,
    evidence: { command: 'node --test', status: 'passed', result: 'tests 1, pass 1, fail 0' },
  };
}

const outcome = (outcomeId: string, note: string, data: Record<string, unknown>) => ({
  report: { kind: 'outcome', outcomeId, note, data },
});

describe('runCardReviewSample with a scripted reviewer', () => {
  let ipc: IpcServer;
  let staged: CardStagedCase;
  beforeAll(async () => {
    // TCP only: the scripted reviewer posts over HTTP like `aom` does (startCardIpc also opens the Unix socket)
    ipc = new IpcServer();
    await ipc.start();
    staged = makeStaged();
  });
  afterAll(async () => {
    await ipc.stop();
  });

  const sample = async (
    script: (input: Parameters<ScriptedAdapter['start']>[0], ctl: Ctl) => Promise<unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
    more: { paths?: RunnerPaths; log?: (line: string) => void; adapter?: ScriptedAdapter } = {},
  ) => {
    const paths = more.paths ?? runnerPaths(tmp('aom-card-data-'));
    const checkoutRoot = createCheckoutRoot(paths.root);
    const dir = tmp('aom-card-out-');
    const adapter = more.adapter ?? new ScriptedAdapter(script);
    const out = await runCardReviewSample({
      adapter,
      ipc,
      paths,
      runtime: 'mock',
      model: 'opus',
      card: CARD,
      staged,
      opaque: OPAQUE,
      dir,
      checkoutRoot,
      ...(signal ? { signal } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      now: () => new Date('2026-12-20T10:00:00Z'),
      log: more.log ?? (() => {}),
    });
    return { out, adapter, dir, paths, checkoutRoot };
  };

  it('runs the reviewer on a checkout of the card branch and scores its verdict', async () => {
    const seen: { cwd?: string; head?: string; remote?: string; rpc?: Record<string, any> } = {};
    const { out, adapter, dir, paths, checkoutRoot } = await sample(async (input, ctl) => {
      seen.cwd = input.cwd;
      seen.head = git(input.cwd, ['rev-parse', 'HEAD']).trim();
      seen.remote = git(input.cwd, ['remote', 'get-url', 'origin']).trim();
      seen.rpc = (await ctl.post('/v1/rpc', { method: 'card.get', params: {} })).json;
      const r = await ctl.post(
        '/v1/report',
        outcome('changes', 'src/split.ts:2 drops the remainder, so the parts do not add up.', {
          risk: 'medium',
          riskAnalysis: 'Totals can be short.',
        }),
      );
      expect(r.json.accepted).toBe(true);
      return { finalText: 'done' };
    });
    // the shift as a card Review shift receives it
    const input = adapter.inputs[0];
    expect(input?.kind).toBe('card');
    expect(input?.agent.model).toBe('opus');
    expect(input?.agent.roleKey).toBe('reviewer');
    expect(input?.prompt).toContain(CARD.title);
    expect(input?.prompt).toContain(CARD.criteria[0]);
    expect(adapter.instructions[0]).toBe(input?.instructionsMarkdown);
    // a folder of the benchmark's own, never the runner's live worktrees folder (its guard watches that one)
    expect(seen.cwd).toBe(cardCheckoutPath(checkoutRoot, staged.ref));
    expect(seen.cwd?.startsWith(join(paths.root, 'review-checkouts'))).toBe(true);
    expect(seen.cwd?.startsWith(paths.worktrees)).toBe(false);
    expect(relative(paths.root, seen.cwd as string)).not.toMatch(/bench|defect|seed/i);
    expect(existsSync(paths.worktrees)).toBe(false);
    expect(seen.head).toBe(staged.headSha);
    expect(seen.remote).toBe(cardRemoteOf(OPAQUE));
    expect(JSON.stringify(seen.rpc)).toContain(CARD.title);
    // scored
    expect(out.decision).toBe('changes');
    expect(out.risk).toBe('medium');
    expect(out.noVerdict).toBeNull();
    expect(out.result.outcome).toBe('completed');
    const findings = JSON.parse(readFileSync(join(dir, 'findings.json'), 'utf8')) as Array<{
      path: string;
      line: number;
      severity: string;
    }>;
    expect(findings).toContainEqual(
      expect.objectContaining({ path: 'src/split.ts', line: 2, severity: 'high' }),
    );
    for (const f of [
      'brief.json',
      'instructions.md',
      'prompt.md',
      'texts.json',
      'report.json',
      'run-result.json',
    ])
      expect(existsSync(join(dir, f))).toBe(true);
    // the checkout is gone after the sample
    expect(existsSync(seen.cwd as string)).toBe(false);
  });

  it('refuses an approval without a checklist with the production message, then takes the next one', async () => {
    const seen: { first?: Record<string, any>; second?: Record<string, any> } = {};
    const { out, dir } = await sample(async (_input, ctl) => {
      const base = { risk: 'low', riskAnalysis: 'Small change.' };
      seen.first = (await ctl.post('/v1/report', outcome('approve', 'Looks right.', base))).json;
      seen.second = (
        await ctl.post(
          '/v1/report',
          outcome('approve', 'Looks right.', {
            ...base,
            checklist: { items: [{ text: CARD.criteria[0], verdict: 'met', reason: 'tested' }] },
          }),
        )
      ).json;
      return {};
    });
    expect(seen.first?.accepted).toBe(false);
    expect(seen.first?.error).toBe(CHECKLIST_REQUIRED);
    expect(seen.second?.accepted).toBe(true);
    expect(out.decision).toBe('approve');
    const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) as { refused: unknown[] };
    expect(report.refused).toHaveLength(1);
  });

  describe("the sample's own agent folder goes however the sample ends", () => {
    const agentsOf = (paths: RunnerPaths) =>
      existsSync(paths.agents) ? readdirSync(paths.agents).sort() : [];
    const withSibling = () => {
      const paths = runnerPaths(tmp('aom-card-data-'));
      const sibling = randomUUID();
      mkdirSync(join(paths.agentDir(sibling), 'home'), { recursive: true });
      writeFileSync(join(paths.agentDir(sibling), 'home', 'keep.txt'), 'other sample');
      return { paths, sibling };
    };

    it('an agent killed with SIGKILL: its folder is gone, the next sample and other folders stay, records are written', async () => {
      const { paths, sibling } = withSibling();
      const seen: {
        first?: string;
        second?: string;
        firstGoneDuringSecond?: boolean;
        secondThere?: boolean;
      } = {};
      const killed = await sample(
        async (input) => {
          seen.first = dirname(input.sandbox.home);
          // the agent process dies at once, the way a SIGKILL ends it
          throw new Error('killed by SIGKILL');
        },
        undefined,
        undefined,
        { paths },
      );
      expect(killed.out.result.outcome).toBe('failed');
      const second = await sample(
        async (input) => {
          seen.second = dirname(input.sandbox.home);
          seen.secondThere = existsSync(seen.second);
          seen.firstGoneDuringSecond = !existsSync(seen.first as string);
          return { finalText: 'done' };
        },
        undefined,
        undefined,
        { paths },
      );
      expect(dirname(seen.first as string)).toBe(paths.agents);
      expect(seen.secondThere).toBe(true);
      expect(seen.firstGoneDuringSecond).toBe(true);
      expect(existsSync(seen.first as string)).toBe(false);
      expect(existsSync(seen.second as string)).toBe(false);
      expect(agentsOf(paths)).toEqual([sibling]);
      expect(readFileSync(join(paths.agentDir(sibling), 'home', 'keep.txt'), 'utf8')).toBe('other sample');
      for (const d of [killed.dir, second.dir]) {
        expect(existsSync(join(d, 'run-result.json'))).toBe(true);
        expect(existsSync(join(d, 'report.json'))).toBe(true);
      }
    });

    it('a sample stopped at the time limit leaves no agent folder', async () => {
      const { paths, sibling } = withSibling();
      const { out } = await sample(
        (_input, ctl) => new Promise((resolve) => ctl.signal.addEventListener('abort', () => resolve({}))),
        200,
        undefined,
        { paths },
      );
      expect(out.result.outcome).toBe('timeout');
      expect(agentsOf(paths)).toEqual([sibling]);
    });

    it('a setup that throws before the shift starts leaves no agent folder', async () => {
      const { paths, sibling } = withSibling();
      const adapter = new ScriptedAdapter(async () => ({}));
      adapter.writeInstructions = async () => {
        throw new Error('cannot write the instructions');
      };
      const { out } = await sample(async () => ({}), undefined, undefined, { paths, adapter });
      expect(adapter.inputs).toHaveLength(0);
      expect(out.noVerdict).toBe('error');
      expect(agentsOf(paths)).toEqual([sibling]);
    });

    it('a process exit during the sample removes the folder; the exit hook is gone after the sample', async () => {
      const before = process.listenerCount('exit');
      const seen: { during?: number; goneOnExit?: boolean } = {};
      const { paths } = withSibling();
      await sample(
        async (input) => {
          seen.during = process.listenerCount('exit');
          const hook = process.listeners('exit').at(-1) as (code: number) => void;
          hook(130);
          seen.goneOnExit = !existsSync(dirname(input.sandbox.home));
          return {};
        },
        undefined,
        undefined,
        { paths },
      );
      expect(seen.during).toBe(before + 1);
      expect(seen.goneOnExit).toBe(true);
      expect(process.listenerCount('exit')).toBe(before);
    });

    it.skipIf(process.getuid?.() === 0)(
      'a removal failure is logged and does not change the outcome',
      async () => {
        const { paths } = withSibling();
        const lines: string[] = [];
        const seen: { agentDir?: string } = {};
        const { out } = await sample(
          async (input) => {
            seen.agentDir = dirname(input.sandbox.home);
            // the folder cannot be removed: its parent refuses writes
            chmodSync(paths.agents, 0o500);
            return { finalText: 'I looked at it.' };
          },
          undefined,
          undefined,
          { paths, log: (l) => lines.push(l) },
        );
        try {
          expect(out.noVerdict).toBe('no_verdict');
          expect(out.result.outcome).toBe('failed');
          expect(lines.some((l) => l.includes(seen.agentDir as string))).toBe(true);
        } finally {
          chmodSync(paths.agents, 0o700);
          rmSync(seen.agentDir as string, { recursive: true, force: true });
        }
      },
    );
  });

  it('records a shift that ends without a verdict as no_verdict, never as a miss', async () => {
    const { out } = await sample(async () => ({ finalText: 'I looked at it.' }));
    expect(out.decision).toBeNull();
    expect(out.noVerdict).toBe('no_verdict');
    expect(out.result.outcome).toBe('failed');
  });

  it('records a reviewer that asks a question instead of a verdict', async () => {
    const { out } = await sample(async (_input, ctl) => {
      await ctl.post('/v1/report', {
        report: { kind: 'question', text: 'Which rounding?', doing: 'reviewing' },
      });
      return {};
    });
    expect(out.noVerdict).toBe('question');
    expect(out.result.outcome).toBe('failed');
  });

  it('stops a shift at the time limit and records a timeout', async () => {
    const { out } = await sample(
      (_input, ctl) => new Promise((resolve) => ctl.signal.addEventListener('abort', () => resolve({}))),
      200,
    );
    expect(out.result.outcome).toBe('timeout');
    expect(out.decision).toBeNull();
  });

  it('stops the shift when the run is aborted mid-review and removes the checkout', async () => {
    const ac = new AbortController();
    const seen: { cwd?: string; stopped?: boolean } = {};
    const { out } = await sample(
      (input, ctl) =>
        new Promise((resolve) => {
          seen.cwd = input.cwd;
          ctl.signal.addEventListener('abort', () => {
            seen.stopped = true;
            resolve({});
          });
          ac.abort();
        }),
      undefined,
      ac.signal,
    );
    expect(seen.stopped).toBe(true);
    expect(out.decision).toBeNull();
    expect(out.noVerdict).toBe('error');
    expect(out.result.outcome).toBe('failed');
    expect(existsSync(seen.cwd as string)).toBe(false);
  });

  it('does not start a shift when the run was aborted before the sample', async () => {
    const ac = new AbortController();
    ac.abort();
    const { out, adapter, checkoutRoot } = await sample(async () => ({}), undefined, ac.signal);
    expect(adapter.inputs).toHaveLength(0);
    expect(out.noVerdict).toBe('error');
    expect(existsSync(cardCheckoutPath(checkoutRoot, staged.ref))).toBe(false);
  });

  it('refuses an outcome the Review stage does not have', async () => {
    const seen: { r?: Record<string, any> } = {};
    const { out } = await sample(async (_input, ctl) => {
      seen.r = (await ctl.post('/v1/report', outcome('handoff', 'built', {}))).json;
      return {};
    });
    expect(seen.r?.accepted).toBe(false);
    expect(out.noVerdict).toBe('no_verdict');
  });
});
