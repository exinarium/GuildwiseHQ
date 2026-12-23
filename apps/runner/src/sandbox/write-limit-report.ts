import { resetHarnessProbe } from '../adapters/harness-session.ts';
import type { RuntimeAdapter } from '../adapters/types.ts';
import { resetMacScopedProbe } from '../box/macos-launch.ts';
import type { PathLimitedEnforcement } from './path-limited.ts';

/** What the runtime report says about a runtime's write limit (`RuntimeInfo.writeLimit`, docs/RUNNER.md "Path-limited edit"). */
export interface WriteLimitFact {
  writeLimit: 'proven' | 'not_working' | 'unknown';
  writeLimitReason?: string;
}

const MAX_REASON = 500;

/** `refused` is not working, with the refusal text a shift start would give; any other answer is proven. */
export const writeLimitFact = (e: PathLimitedEnforcement): WriteLimitFact =>
  e.kind === 'refused'
    ? { writeLimit: 'not_working', writeLimitReason: e.reason.slice(0, MAX_REASON) }
    : { writeLimit: 'proven' };

/**
 * The write-limit result of each runtime, probed by the adapter's own `pathLimitedEnforcement()` (the call its shift start makes)
 * and kept until the next refresh, so the runtime report never runs a probe by itself. Refreshed at startup, on rescan and after
 * a runtime install.
 */
export class WriteLimitReport {
  private facts = new Map<string, WriteLimitFact>();
  private running: Promise<void> | undefined;

  get(runtime: string): WriteLimitFact | undefined {
    return this.facts.get(runtime);
  }

  /**
   * Probes every adapter that has the check. `fresh` drops the probes' ten-minute caches first (dropping a cache only makes the
   * next shift start probe again, never looser). One refresh runs at a time: a second call waits for the running one, and a
   * `fresh` call that arrives while one runs then runs its own fresh refresh (the running one may hold a stale probe).
   */
  refresh(adapters: Iterable<RuntimeAdapter>, opts: { fresh: boolean }): Promise<void> {
    if (this.running) {
      if (!opts.fresh) return this.running;
      const list = [...adapters];
      return this.running.then(() => this.refresh(list, opts));
    }
    const list = [...adapters].filter((a) => typeof a.pathLimitedEnforcement === 'function');
    const run = (async () => {
      if (opts.fresh) {
        resetHarnessProbe();
        resetMacScopedProbe();
      }
      for (const a of list) {
        try {
          const e = await (a.pathLimitedEnforcement as () => Promise<PathLimitedEnforcement>)();
          this.facts.set(a.id, writeLimitFact(e));
        } catch (err) {
          this.facts.set(a.id, {
            writeLimit: 'unknown',
            writeLimitReason: `the check could not run: ${(err as Error).message}`.slice(0, MAX_REASON),
          });
        }
      }
    })().finally(() => {
      this.running = undefined;
    });
    this.running = run;
    return run;
  }
}
