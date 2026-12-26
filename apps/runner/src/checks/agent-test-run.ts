import {
  AGENT_TEST_FILES_MAX,
  AGENT_TEST_LOG_MAX,
  type AgentTestRunCommandResult,
  type AgentTestRunPayload,
  agentTestPathProblem,
  type MergeCheckJobInput,
  type MergeCheckJobView,
  type MergeCheckResult,
} from '@aom/shared';
import type { MergeCheckHealth } from '../merge-check/service.ts';

/**
 * `aom test run <file>...`: an agent runs named test files of its own card in the merge-check service's sealed box.
 *
 * The runner checks what only it can see (each path at the committed head of the card branch, the service's health) and
 * forwards the files to the server, which takes the card and the repository from the shift, never from the agent. The
 * server sends `testrun.request` back with the resolved suites; this module submits it to the service as a `request`
 * job (after every waiting merge job), waits, redacts the logs again and answers the result.
 */

export type GitLike = (
  cwd: string,
  args: string[],
) => Promise<{ exitCode: number; stdout: string; stderr?: string }>;

/** What the CLI sends. Anything else (a card, a repository, a command) is refused. */
export function parseTestFilesParams(
  params: Record<string, unknown>,
): { files: string[] } | { error: string } {
  const extra = Object.keys(params).filter((k) => k !== 'files');
  if (extra.length) return { error: `aom test run takes test file paths only (not ${extra.join(', ')})` };
  const files = params.files;
  if (!Array.isArray(files) || files.length === 0 || files.some((f) => typeof f !== 'string'))
    return { error: 'aom test run needs one or more test file paths' };
  const norm = [...new Set((files as string[]).map((f) => f.replace(/^\.\//, '')))];
  if (norm.length > AGENT_TEST_FILES_MAX)
    return { error: `aom test run takes at most ${AGENT_TEST_FILES_MAX} files at once` };
  return { files: norm };
}

/**
 * Checks each path against the tree of the committed head (never the file system): a relative, normalised path of a
 * regular test file. Every refused path is named with its reason.
 */
export async function checkTestFilesAtHead(
  git: GitLike,
  checkout: string,
  head: string,
  files: readonly string[],
): Promise<string[]> {
  const problems: string[] = [];
  for (const f of files) {
    const p = agentTestPathProblem(f);
    if (p) {
      problems.push(`${f}: ${p}`);
      continue;
    }
    const r = await git(checkout, ['ls-tree', '-z', head, '--', f]);
    const entry = r.exitCode === 0 ? (r.stdout.split('\0')[0] ?? '') : '';
    const m = /^(\d{6}) (\w+) [0-9a-f]+\t(.*)$/s.exec(entry);
    if (!m || m[3] !== f) {
      problems.push(`${f}: not in the committed card branch (commit it first)`);
      continue;
    }
    if (m[2] !== 'blob' || (m[1] !== '100644' && m[1] !== '100755'))
      problems.push(`${f}: not a regular file (a symlink, a folder or a submodule)`);
  }
  return problems;
}

/** The reason the service cannot take a request now, or null. */
export async function serviceProblem(health: () => Promise<MergeCheckHealth>): Promise<string | null> {
  try {
    const h = await health();
    return h.unavailable ? `the test service is not available on this workstation: ${h.unavailable}` : null;
  } catch (err) {
    return `the test service is not available on this workstation: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export interface TestFilesRpcInput {
  kind: string;
  isDevops: boolean;
  /** The card shift's worktree on the card branch. */
  worktree: string | undefined;
  params: Record<string, unknown>;
  git: GitLike;
  health: () => Promise<MergeCheckHealth>;
  forward: (params: { files: string[]; headSha: string }) => Promise<{ ok: boolean; [k: string]: unknown }>;
}

/** The runner side of `test.files`: refuses what it can and forwards only files and the committed head. */
export async function testFilesRpc(o: TestFilesRpcInput): Promise<{ ok: boolean; [k: string]: unknown }> {
  const fail = (error: string) => ({ ok: false, error });
  if (o.kind !== 'card' || o.isDevops) return fail("only a card shift can run its card's tests");
  if (!o.worktree) return fail('this card has no branch yet (no worktree of the card branch in this shift)');
  const parsed = parseTestFilesParams(o.params);
  if ('error' in parsed) return fail(parsed.error);
  const head = await o.git(o.worktree, ['rev-parse', 'HEAD']);
  const headSha = head.stdout.trim();
  if (head.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(headSha))
    return fail('this card has no committed head yet');
  const problems = await checkTestFilesAtHead(o.git, o.worktree, headSha, parsed.files);
  if (problems.length) return fail(`nothing was run; refused:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  const svc = await serviceProblem(o.health);
  if (svc) return fail(svc);
  return o.forward({ files: parsed.files, headSha });
}

export interface MergeCheckClientLike {
  submit(job: MergeCheckJobInput): Promise<MergeCheckJobView>;
  get(jobId: string, waitMs?: number): Promise<MergeCheckJobView | null>;
  cancel(jobId: string): Promise<boolean>;
  logs?(jobId: string, name: string): Promise<string | null>;
}

export interface AgentTestRunsDeps {
  client: () => MergeCheckClientLike;
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  git: GitLike;
  /** The runner's redaction with its registered secrets (the service process has none of them). */
  redact: (text: string) => string;
  send?: (
    type: 'testrun.progress',
    payload: { runId: string; state: 'queued' | 'running'; position: number | null },
  ) => void;
  now?: () => number;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The runner command `testrun.request`: one request job through the merge-check service. */
export class AgentTestRuns {
  constructor(private readonly deps: AgentTestRunsDeps) {}

  async run(p: AgentTestRunPayload): Promise<AgentTestRunCommandResult> {
    const now = this.deps.now ?? Date.now;
    const acceptedAt = now();
    const notRun = (
      reasonKind: MergeCheckResult['reasonKind'],
      reason: string,
    ): AgentTestRunCommandResult => ({
      result: {
        jobId: p.runId,
        status: 'not_run',
        reason: this.deps.redact(reason).slice(0, 500),
        reasonKind,
        tested: null,
        conflict: null,
        suites: [],
        attempts: 1,
        startedAt: acceptedAt,
        finishedAt: now(),
        durationMs: 0,
      },
      logs: [],
    });
    const repo = await this.deps.findRepo(p.repo.remoteUrlNormalized);
    if (!repo) return notRun('checkout', `the workstation has no clone of ${p.repo.name}`);
    // the newest working branch: the runner's own git, outside any box; never an old base silently
    const fetched = await this.deps.git(repo.localPath, ['fetch', '--quiet', 'origin', p.baseBranch]);
    if (fetched.exitCode !== 0)
      return notRun(
        'checkout',
        `the working branch ${p.baseBranch} could not be fetched: ${(fetched.stderr ?? '').trim()}`,
      );
    const tip = await this.deps.git(repo.localPath, [
      'rev-parse',
      '--verify',
      `refs/remotes/origin/${p.baseBranch}^{commit}`,
    ]);
    const base = tip.stdout.trim();
    if (tip.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(base))
      return notRun('checkout', `the working branch ${p.baseBranch} has no commit on origin`);
    const client = this.deps.client();
    let view: MergeCheckJobView;
    try {
      view = await client.submit({
        jobId: p.runId,
        purpose: 'request',
        projectId: p.projectId,
        projectKey: p.projectKey,
        repo: p.repo,
        base: { branch: p.baseBranch, commit: base },
        merges: [{ ref: p.card.ref, branch: p.card.branch, commit: p.card.commit }],
        tests: p.tests,
        testServices: p.testServices,
        ...(p.projectPath ? { projectPath: p.projectPath } : {}),
        jobMinutes: p.jobMinutes,
      });
    } catch (err) {
      return notRun('unavailable', `the test service did not take the run: ${errText(err)}`);
    }
    let last = '';
    let startedAt: number | null = null;
    for (;;) {
      if (view.state !== 'done') {
        const key = `${view.state}:${view.position}`;
        if (view.state === 'running' && startedAt === null) startedAt = now();
        if (key !== last) {
          last = key;
          this.deps.send?.('testrun.progress', {
            runId: p.runId,
            state: view.state,
            position: view.position,
          });
        }
      }
      if (view.state === 'done' && view.result) break;
      let next: MergeCheckJobView | null;
      try {
        next = await client.get(p.runId, 25_000);
      } catch (err) {
        return notRun('unavailable', `the test service stopped answering: ${errText(err)}`);
      }
      if (!next) return notRun('unavailable', 'the test service lost the run');
      view = next;
    }
    const result = this.redactResult(view.result);
    const logs: AgentTestRunCommandResult['logs'] = [];
    for (const s of result.suites) {
      if (!s.log || !client.logs) continue;
      const text = await client.logs(p.runId, s.log).catch(() => null);
      if (text) logs.push({ suite: s.name, text: this.deps.redact(text).slice(-AGENT_TEST_LOG_MAX) });
    }
    return { result, logs, queuedMs: Math.max(0, (startedAt ?? now()) - acceptedAt) };
  }

  async cancel(runId: string): Promise<boolean> {
    try {
      return await this.deps.client().cancel(runId);
    } catch {
      return false;
    }
  }

  /** The service redacts the common secret shapes only: redact again with the registered secrets. */
  private redactResult(r: MergeCheckResult): MergeCheckResult {
    const red = this.deps.redact;
    return {
      ...r,
      reason: r.reason === null ? null : red(r.reason),
      suites: r.suites.map((s) => ({
        ...s,
        ...(s.reason ? { reason: red(s.reason) } : {}),
        outputTail: s.outputTail === null || s.outputTail === undefined ? s.outputTail : red(s.outputTail),
        failing: s.failing.map((f) => ({ ...f, ...(f.message ? { message: red(f.message) } : {}) })),
      })),
    };
  }
}
