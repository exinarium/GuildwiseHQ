import { join } from 'node:path';
import { type PrReviewRunPayload, PrReviewRunPayloadSchema } from '@aom/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatStartInput } from '../src/adapters/types.ts';
import { actorScope } from '../src/forge/app-actor.ts';
import { GitHubForge, MemoryTokenStore } from '../src/forge/index.ts';
import type { ForgeEnv } from '../src/forge/types.ts';
import { runnerPaths } from '../src/paths.ts';
import { type BenchSet, loadSet } from '../src/review/benchmark/manifest.ts';
import { intentPayload, runBenchmark } from '../src/review/benchmark/run.ts';
import { type StagedCase, stageCase, stageRoot } from '../src/review/benchmark/stage.ts';
import { forgeIntent, PrReviewCommands } from '../src/review/pr-review-commands.ts';
import { MemoryReviewerTokenStore } from '../src/review/reviewer-tokens.ts';
import type { ExecOptions, ExecResult, Executor } from '../src/toolchain/exec.ts';
import { ghJsonFieldError } from './gh-json-fields.ts';
import { scriptedReviewer } from './helpers/scripted-reviewer.ts';
import { cleanupTmp, tmp } from './helpers.ts';

const SET_ROOT = join(import.meta.dirname, '../../../benchmarks/review-defects');
const COULD_NOT = 'could not read the pull request description';
const REMOTE = 'https://github.com/acme/toy.git';
const NORMALIZED = 'github.com/acme/toy';

/** Answers `gh` by rules on the whole command line and records every call. */
class FakeExec implements Executor {
  readonly calls: string[] = [];
  constructor(readonly rules: Array<[RegExp, Partial<ExecResult>]> = []) {}
  async run(cmd: string, args: string[], _opts?: ExecOptions): Promise<ExecResult> {
    const line = [cmd, ...args].join(' ');
    this.calls.push(line);
    const badJson = /(^|\/)gh$/.test(cmd) ? ghJsonFieldError(args) : null;
    if (badJson) return badJson;
    for (const [re, r] of this.rules) if (re.test(line)) return { exitCode: 0, stdout: '', stderr: '', ...r };
    return { exitCode: 127, stdout: '', stderr: 'not found' };
  }
}

/** A forge env shaped like the Runner's (`exec`, `fetch`, `tokens`), passed through `actorScope` as `scopeFor` does. */
function liveForgeEnv(exec: Executor): ForgeEnv {
  const base: ForgeEnv = {
    exec,
    fetch: (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch,
    tokens: new MemoryTokenStore(),
    processEnv: {},
  };
  return actorScope(base, null, undefined).forgeEnv;
}

const prView = /^gh pr view 1 --repo acme\/toy --json body,closingIssuesReferences$/;

let set: BenchSet;
let staged: StagedCase;
let base: string;

beforeAll(async () => {
  set = loadSet(SET_ROOT, { caseIds: ['cross-01'] });
  base = tmp();
  const entry = set.manifest.cases[0];
  if (!entry) throw new Error('cross-01 is missing from the set');
  staged = await stageCase(set, entry, stageRoot(join(base, 'stage-runner'), set.checksum));
}, 120_000);

afterEach(() => vi.restoreAllMocks());
afterAll(() => cleanupTmp());

describe('the review benchmark reads the description from the case, never from a git host', () => {
  async function bench(prompt: 'current' | 'baseline') {
    const logs: string[] = [];
    const inputs: ChatStartInput[] = [];
    const changeIntent = vi.spyOn(GitHubForge.prototype, 'changeIntent');
    const root = tmp();
    const result = await runBenchmark({
      set,
      models: [{ runtime: 'claude-code', model: 'sonnet' }],
      samples: 1,
      out: join(root, 'out'),
      paths: runnerPaths(join(root, 'runner')),
      adapters: new Map([
        [
          'claude-code',
          scriptedReviewer(
            () => ({ findings: [] }),
            (i) => inputs.push(i),
          ),
        ],
      ]),
      sandboxState: () => ({ state: 'enforced', reason: 'test' }),
      timeoutMs: 10_000,
      prompt,
      log: (l) => logs.push(l),
    });
    return { logs, inputs, result, changeIntent };
  }

  it('current prompt: no read error, and the case card description reaches the prompt', async () => {
    const { logs, inputs, result, changeIntent } = await bench('current');
    expect(result.samples.map((s) => s.verdict)).not.toContain('errored');
    expect(logs.filter((l) => l.includes(COULD_NOT) || l.includes("reading 'run'"))).toEqual([]);
    expect(changeIntent).not.toHaveBeenCalled();
    const description = intentPayload(SET_ROOT, set.manifest.cases[0] as never, 'current').workItem
      ?.description;
    expect(description).toBeTruthy();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.message).toContain(description);
  }, 120_000);

  it('baseline prompt: no read error and no git host lookup (it reached an empty forge env before)', async () => {
    const { logs, inputs, changeIntent } = await bench('baseline');
    expect(inputs).toHaveLength(1);
    expect(
      logs.filter((l) => l.includes(COULD_NOT) || l.includes('TypeError') || l.includes("reading 'run'")),
    ).toEqual([]);
    expect(changeIntent).not.toHaveBeenCalled();
  }, 120_000);

  it('PrReviewCommands built like the benchmark (no forge env) refuses a non-replay payload without a forge call', async () => {
    const heads = vi.spyOn(GitHubForge.prototype, 'changeHeads');
    const intent = vi.spyOn(GitHubForge.prototype, 'changeIntent');
    const cmds = new PrReviewCommands({
      paths: runnerPaths(join(tmp(), 'runner')),
      adapters: new Map([['claude-code', scriptedReviewer(() => ({ findings: [] }))]]),
      tokens: new MemoryReviewerTokenStore(),
      forgeEnv: null,
      findRepo: async () => ({ localPath: staged.clone, remoteUrl: REMOTE }),
      gitAuth: async () => ({ args: [], env: {} }),
      sandboxState: () => ({ state: 'enforced', reason: 'test' }),
      fetch: (() => {
        throw new Error('no HTTP');
      }) as unknown as typeof fetch,
      log: () => undefined,
    });
    const r = await cmds.run(payload({ offline: true, replay: undefined }));
    expect(r).toMatchObject({ outcome: 'failed' });
    expect(JSON.stringify(r)).toContain('no git host');
    expect(heads).not.toHaveBeenCalled();
    expect(intent).not.toHaveBeenCalled();
  });
});

describe('forgeIntent: the live read of the description', () => {
  it('returns the body read with gh', async () => {
    const exec = new FakeExec([
      [prView, { stdout: '{"body":"Adds the thing.","closingIssuesReferences":[]}' }],
    ]);
    const got = await forgeIntent(liveForgeEnv(exec), async () => ({ localPath: '/x', remoteUrl: REMOTE }))(
      payload(),
    );
    expect(got).toEqual({ prBody: { state: 'present', text: 'Adds the thing.' }, issue: null });
  });

  it('reads a same-repository closing issue', async () => {
    const refs = [{ number: 3, repository: { name: 'toy', owner: { login: 'acme' } } }];
    const exec = new FakeExec([
      [prView, { stdout: JSON.stringify({ body: 'Fixes it.', closingIssuesReferences: refs }) }],
      [
        /^gh issue view 3 --repo acme\/toy --json title,body$/,
        { stdout: '{"title":"Broken","body":"It breaks."}' },
      ],
    ]);
    const got = await forgeIntent(liveForgeEnv(exec), async () => ({ localPath: '/x', remoteUrl: REMOTE }))(
      payload(),
    );
    expect(got.issue).toEqual({ title: 'Broken', body: 'It breaks.' });
  });

  it('an empty body is empty, not unavailable', async () => {
    const exec = new FakeExec([[prView, { stdout: '{"body":"  ","closingIssuesReferences":[]}' }]]);
    const got = await forgeIntent(liveForgeEnv(exec), async () => ({ localPath: '/x', remoteUrl: REMOTE }))(
      payload(),
    );
    expect(got.prBody).toEqual({ state: 'empty' });
  });
});

describe('the live path: PrReviewCommands with the Runner forge env reads the description into the prompt', () => {
  async function live(exec: FakeExec) {
    exec.rules.push([
      /^gh pr view 1 --repo acme\/toy --json headRefOid,baseRefOid$/,
      { stdout: JSON.stringify({ headRefOid: staged.headSha, baseRefOid: staged.baseSha }) },
    ]);
    const logs: string[] = [];
    const inputs: ChatStartInput[] = [];
    const forgeEnv = liveForgeEnv(exec);
    const tokens = new MemoryReviewerTokenStore();
    tokens.set(REMOTE, 'ghp_test');
    const cmds = new PrReviewCommands({
      paths: runnerPaths(join(tmp(), 'runner')),
      adapters: new Map([
        [
          'claude-code',
          scriptedReviewer(
            () => ({ findings: [] }),
            (i) => inputs.push(i),
          ),
        ],
      ]),
      tokens,
      forgeEnv,
      findRepo: async (n) => (n === NORMALIZED ? { localPath: staged.clone, remoteUrl: REMOTE } : undefined),
      gitAuth: async () => ({ args: [], env: {} }),
      sandboxState: () => ({ state: 'enforced', reason: 'test' }),
      fetch: (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch,
      log: (l) => logs.push(l),
      scope: (plan) => actorScope(forgeEnv, null, plan),
    });
    // a live review: heads and description both come from the host (gh), the commits from the clone's origin
    const r = await cmds.run(payload());
    return { r, logs, inputs };
  }

  it('the body reaches the prompt and nothing logs a read error', async () => {
    const exec = new FakeExec([
      [prView, { stdout: '{"body":"Adds the thing.","closingIssuesReferences":[]}' }],
    ]);
    const { r, logs, inputs } = await live(exec);
    expect(r).toMatchObject({ outcome: 'completed' });
    expect(exec.calls.filter((c) => prView.test(c))).toHaveLength(1);
    expect(inputs[0]?.message).toContain('Adds the thing.');
    expect(logs.filter((l) => l.includes(COULD_NOT) || l.includes('no description'))).toEqual([]);
  }, 60_000);

  it('an empty description: the review finishes and logs one clear line', async () => {
    const exec = new FakeExec([[prView, { stdout: '{"body":"","closingIssuesReferences":[]}' }]]);
    const { r, logs, inputs } = await live(exec);
    expect(r).toMatchObject({ outcome: 'completed' });
    expect(inputs[0]?.message).toContain('the pull request has no description');
    expect(logs.filter((l) => l.includes('the pull request has no description'))).toHaveLength(1);
    expect(logs.filter((l) => l.includes(COULD_NOT))).toEqual([]);
  }, 60_000);

  it('a failing host read: the review finishes and logs exactly one reason, no TypeError', async () => {
    const exec = new FakeExec([[prView, { exitCode: 1, stderr: 'HTTP 502' }]]);
    const { r, logs, inputs } = await live(exec);
    expect(r).toMatchObject({ outcome: 'completed' });
    expect(inputs[0]?.message).toContain('Pull request description: not available');
    const lines = logs.filter((l) => l.includes(COULD_NOT));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('gh pr view failed: HTTP 502');
    expect(logs.join('\n')).not.toContain('TypeError');
  }, 60_000);
});

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function payload(over: Partial<PrReviewRunPayload> = {}): PrReviewRunPayload {
  return PrReviewRunPayloadSchema.parse({
    runId: crypto.randomUUID(),
    projectId: uuid(10),
    prReviewId: crypto.randomUUID(),
    projectRepoId: uuid(11),
    remoteUrlNormalized: NORMALIZED,
    prNumber: 1,
    baseRef: 'main',
    title: 'Add the thing',
    reviewer: 'first',
    runtime: 'claude-code',
    model: 'sonnet',
    timeoutMs: 10_000,
    ...over,
  });
}
