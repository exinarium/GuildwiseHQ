import { spawn } from 'node:child_process';
import { constants as osConstants, setPriority } from 'node:os';
import { selfCommand } from '../shims.ts';
import { GraphIndexError, type IndexOutcome, type IndexTreeOptions } from './core.ts';

/** What the graph worker process runs: `indexTree` options without functions (the clock is a time). */
export type GraphJobSpec = Omit<IndexTreeOptions, 'now' | 'tree'> & {
  tree: string;
  /** `now()` of the runner when the job was handed over: the manifest's `indexedAt`. */
  nowIso: string;
};

/** A message from the graph worker process. */
export type GraphWorkerMessage =
  | { type: 'done'; outcome: IndexOutcome }
  | { type: 'failed'; code?: GraphIndexError['code']; message: string };

/** The default limit of one graph job: a cold index of a large repository on a loaded machine takes a few minutes. */
export const GRAPH_JOB_TIMEOUT_MS = 15 * 60_000;

/** The graph worker process ended without an answer (a crash, a kill, or the timeout). */
export class GraphJobError extends Error {}

export interface RunGraphJobOptions {
  timeoutMs?: number;
  /** Called with the worker's pid once it started, before the job is handed over (tests use it to kill the worker). */
  onStart?: (pid: number) => void;
  /** The command that starts the worker (default `selfCommand('graph-worker')`; tests run the built `dist/graph-worker.mjs`). */
  command?: string[];
}

const STDERR_TAIL = 4096;

/** The runner's environment for the worker, without a test runner's own pool variables (the worker is no test worker). */
function workerEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VITEST_')));
}

/**
 * Runs one graph job in a short-lived child process (src/graph/worker.ts) at below-normal priority, so the runner's own
 * event loop stays free for `aom` commands and the server while a repository is parsed, resolved and written. The child
 * reads blobs through `git cat-file --batch` only; every `git()` call was made by the runner before (src/graph/update.ts).
 * Rejects with `GraphIndexError` for a known failure the worker reported, and `GraphJobError` when the worker crashed, was
 * killed, or ran past `timeoutMs` (then it is killed): the graph on disk is the previous one, the manifest last. A worker
 * that ends without an answer is always reported from its exit (code, signal, stderr tail), also one that was gone
 * before it took its job: a failed send only kills the worker and adds a note, so one event gives one message.
 */
export function runGraphJob(spec: GraphJobSpec, opts: RunGraphJobOptions = {}): Promise<IndexOutcome> {
  const timeoutMs = opts.timeoutMs ?? GRAPH_JOB_TIMEOUT_MS;
  const [bin, ...pre] = opts.command ?? selfCommand('graph-worker');
  return new Promise<IndexOutcome>((resolve, reject) => {
    const child = spawn(bin as string, pre, {
      env: workerEnv(),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'advanced',
    });
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let notHandedOver: Error | null = null;
    const finish = (err: Error | null, outcome?: IndexOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(outcome as IndexOutcome);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-STDERR_TAIL);
    });
    child.on('message', (m: GraphWorkerMessage) => {
      if (m?.type === 'done') finish(null, m.outcome);
      else if (m?.type === 'failed')
        finish(m.code ? new GraphIndexError(m.code) : new Error(m.message || 'the graph worker failed'));
    });
    child.on('error', (err) => finish(new GraphJobError(`the graph worker could not start: ${err.message}`)));
    // 'close', not 'exit': it comes after the IPC channel is drained, so a last 'done' message is never lost to the exit
    child.on('close', (code, signal) => {
      const tail = stderr.trim() ? `: ${stderr.trim()}` : '';
      if (timedOut) finish(new GraphJobError(`timed out after ${timeoutMs} ms${tail}`));
      else
        finish(
          new GraphJobError(
            `ended without an answer (code ${code ?? 'none'}, signal ${signal ?? 'none'})` +
              `${notHandedOver ? `; the job was not handed over: ${notHandedOver.message}` : ''}${tail}`,
          ),
        );
    });
    if (child.pid !== undefined) {
      try {
        setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // the worker lowers its own priority too
      }
      opts.onStart?.(child.pid);
    }
    child.send({ type: 'job', spec }, (err) => {
      if (!err || settled) return;
      notHandedOver = err;
      // the worker cannot get its job now: make sure it ends, so 'close' settles with its exit status and stderr
      child.kill('SIGKILL');
    });
  });
}
