import { W } from './words.ts';

export interface OverviewPhase {
  name: string;
  status: string;
  number: number;
  memberCount: number;
  resolvedCount: number;
}
export interface OverviewColumn {
  name: string;
  cards: Array<{ ref: string; title: string }>;
}
export interface OverviewShift {
  agentName?: string | undefined;
  cardRef: string | null;
  stage: string | null;
  status: string;
}
export interface OverviewRun {
  state: string;
}

export interface OverviewVm {
  progress: { pct: number; label: string; name: string; line: string };
  working: Array<{ agent: string; initials: string; doing: string; to?: string }>;
  nextUp: Array<{ ref: string; title: string }>;
  /** No cards and no phase: the page shows the board's empty state instead of the hero. */
  empty: boolean;
}

const DONE_PHASE = new Set(['done', 'done_with_failures', 'followups_rejected', 'proposed']);
const LIVE_RUN = new Set(['requested', 'preparing', 'queued', 'starting', 'healthy', 'degraded']);

export const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('') || '?';

/** What the Overview tab (w-12) shows, from the project's phases, board, running shifts and test copies. */
export function overviewOf(i: {
  projectKey: string;
  phases: OverviewPhase[];
  columns: OverviewColumn[];
  shifts: OverviewShift[];
  runs: OverviewRun[];
  devops: string | null;
}): OverviewVm {
  const cards = i.columns.flatMap((c) => c.cards);
  const total = cards.length;
  const doneCol = i.columns.find((c) => c.name === 'Done');
  const done = doneCol?.cards.length ?? 0;
  const current = [...i.phases]
    .filter((p) => !DONE_PHASE.has(p.status))
    .sort((a, b) => b.number - a.number)[0];
  let pct: number;
  let name: string;
  if (current) {
    pct = current.memberCount > 0 ? Math.round((current.resolvedCount / current.memberCount) * 100) : 0;
    name = current.name;
  } else {
    pct = total > 0 ? Math.round((done / total) * 100) : 0;
    name = W.noPhase;
  }
  const firstStage = i.columns.find((c) => c.name !== 'Done' && c.cards.length > 0)?.name;
  const line =
    done === 0
      ? `${total} cards planned${firstStage ? ` · first one in ${firstStage.toLowerCase()}` : ''}`
      : `${done} of ${total} cards done`;

  const working: OverviewVm['working'] = i.shifts
    .filter((s) => s.status !== 'ended' && !!s.cardRef && s.cardRef.startsWith(`${i.projectKey}-`))
    .map((s) => {
      const agent = s.agentName ?? 'Agent';
      const verb = W.doing[s.stage ?? ''] ?? W.doing.other;
      return { agent, initials: initialsOf(agent), doing: `${verb} ${s.cardRef}`, to: `/cards/${s.cardRef}` };
    });
  if (i.runs.some((r) => LIVE_RUN.has(r.state))) {
    const agent = i.devops ?? W.devopsFallback;
    working.push({ agent, initials: initialsOf(agent), doing: 'runs the test copy' });
  }

  const nextUp = i.columns
    .filter((c) => c.name !== 'Done')
    .flatMap((c) => c.cards)
    .slice(0, 4)
    .map((c) => ({ ref: c.ref, title: c.title }));

  return {
    progress: { pct, label: 'Current phase', name, line },
    working,
    nextUp,
    empty: total === 0 && i.phases.length === 0,
  };
}
