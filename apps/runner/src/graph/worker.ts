import { constants as osConstants, setPriority } from 'node:os';
import { GraphIndexError, indexTree } from './core.ts';
import type { GraphJobSpec, GraphWorkerMessage } from './job.ts';

/**
 * The graph worker process (started by src/graph/job.ts as `selfCommand('graph-worker')`): takes one job over IPC, runs
 * `indexTree`, answers, and exits. It must never import `git/git.ts` (test/graph-worker-imports.test.ts): `git()`'s guards
 * depend on runner-process state, so the runner made every `git()` call before the job was handed over.
 */
try {
  setPriority(osConstants.priority.PRIORITY_BELOW_NORMAL);
} catch {
  // the runner lowered it already, or the system does not allow it
}

const send = (m: GraphWorkerMessage): Promise<void> =>
  new Promise((resolve) => {
    if (!process.send) return resolve();
    process.send(m, undefined, {}, () => resolve());
  });

if (!process.send) {
  process.stderr.write('the graph worker runs only as a child of the runner\n');
  process.exit(2);
}
// the runner went away: nobody waits for the result
process.on('disconnect', () => process.exit(0));
process.once('message', (m: { type?: string; spec?: GraphJobSpec }) => {
  void (async () => {
    if (m?.type !== 'job' || !m.spec) {
      await send({ type: 'failed', message: 'no job' });
      process.exit(1);
    }
    const { nowIso, ...spec } = m.spec as GraphJobSpec;
    try {
      const outcome = await indexTree({ ...spec, now: () => new Date(nowIso) });
      await send({ type: 'done', outcome });
      process.exit(0);
    } catch (err) {
      await send(
        err instanceof GraphIndexError
          ? { type: 'failed', code: err.code, message: err.message }
          : { type: 'failed', message: err instanceof Error ? err.message : String(err) },
      );
      process.exit(1);
    }
  })();
});
