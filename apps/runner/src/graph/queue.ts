import type { GraphIndexPayload, GraphIndexResult } from '@aom/shared';
import type { MergeRef } from './update.ts';

/** One graph job: the newest request for its repository, and every merge it absorbed. */
export interface GraphJob {
  key: string;
  /** The newest request's payload (an update goes to its `toCommit`). */
  payload: GraphIndexPayload;
  /** The newest request decides: an update (`graph.update` with a target commit) or a full index. */
  isUpdate: boolean;
  /** Every merge that asked for this job, in arrival order (each gets its work-layer entry). */
  merges: MergeRef[];
}

interface Entry extends GraphJob {
  waiters: Array<(r: GraphIndexResult) => void>;
}

/**
 * The graph jobs of the runner (one at a time, runner-wide, first come first served across repositories). Per repository
 * (`key`: vault, folder and repository key) at most one job runs and one waits. A request that finds a waiting job
 * replaces it: the job takes the newer payload, keeps every absorbed merge for the work layer, and answers every caller
 * with its own result, so the server records the newest commit and never sees a failure for a replaced request.
 */
export class GraphJobQueue {
  private readonly slots = new Map<string, { running?: Entry; waiting?: Entry }>();
  private readonly fifo: Entry[] = [];
  private busy = false;

  constructor(private readonly run: (job: GraphJob) => Promise<GraphIndexResult>) {}

  submit(key: string, payload: GraphIndexPayload, isUpdate: boolean): Promise<GraphIndexResult> {
    const merge: MergeRef[] =
      isUpdate && payload.toCommit && payload.merge
        ? [
            {
              ref: payload.merge.ref,
              title: payload.merge.title,
              at: payload.merge.at,
              commit: payload.toCommit,
            },
          ]
        : [];
    return new Promise<GraphIndexResult>((resolve) => {
      const slot = this.slots.get(key) ?? {};
      this.slots.set(key, slot);
      const waiting = slot.waiting;
      if (waiting) {
        waiting.payload = payload;
        waiting.isUpdate = isUpdate;
        waiting.merges.push(...merge);
        waiting.waiters.push(resolve);
        return;
      }
      const entry: Entry = { key, payload, isUpdate, merges: merge, waiters: [resolve] };
      slot.waiting = entry;
      this.fifo.push(entry);
      this.pump();
    });
  }

  /** True while a job for this key runs. */
  running(key: string): boolean {
    return !!this.slots.get(key)?.running;
  }

  /** Jobs running or waiting, runner-wide. */
  get size(): number {
    return this.fifo.length + (this.busy ? 1 : 0);
  }

  private pump(): void {
    if (this.busy) return;
    const entry = this.fifo.shift();
    if (!entry) return;
    const slot = this.slots.get(entry.key) ?? {};
    if (slot.waiting === entry) slot.waiting = undefined;
    slot.running = entry;
    this.slots.set(entry.key, slot);
    this.busy = true;
    const { waiters: _w, ...job } = entry;
    void this.run({ ...job, merges: [...entry.merges] })
      .catch((): GraphIndexResult => ({ ok: false, reason: 'error' }))
      .then((result) => {
        slot.running = undefined;
        if (!slot.waiting) this.slots.delete(entry.key);
        this.busy = false;
        for (const w of entry.waiters) w(result);
        this.pump();
      });
  }
}
