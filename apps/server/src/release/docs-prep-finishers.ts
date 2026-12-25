import type { Queryable, Row } from '../db/sql.ts';

/** What finishing the last task of a phase writes on its row; the step module decides (videos: the authored slugs). */
export type PhaseTasksOutcome = {
  state: 'passed' | 'failed';
  error?: string;
  report?: Record<string, unknown>;
};
export type PhaseTasksFinisher = (
  tx: Queryable,
  run: Row,
  repoId: string,
  tasks: Row[],
) => Promise<PhaseTasksOutcome>;

// Kept apart from docs-prep-tasks.ts and without runtime imports: the step modules register at load time, and they are
// loaded from inside the cycle docs-prep-tasks -> brief -> queries/misc -> docs-prep -> docs-prep-phases -> writer/videos.
const finishers = new Map<string, PhaseTasksFinisher>();

/** Registered by the step modules (`videos/author`, `changelog/write`, ...). */
export function registerPhaseTasksFinisher(key: string, f: PhaseTasksFinisher): void {
  finishers.set(key, f);
}

/** The finisher of a phase (`<step>/<phase>`), if a step module registered one. */
export function phaseTasksFinisher(key: string): PhaseTasksFinisher | undefined {
  return finishers.get(key);
}
