import type { E2eChangeEntry } from '@aom/shared';
import { Badge, Panel } from './ui.tsx';

const STATUS = {
  open: { tone: 'amber', label: 'Open' },
  made: { tone: 'green', label: 'Made' },
  not_made: { tone: 'red', label: 'Not made' },
} as const;

const SOURCE: Record<E2eChangeEntry['source'], string> = {
  planner: 'the planner',
  architect: 'the architect',
  pre_reviewer: 'the pre-reviewer',
  reviewer: 'the reviewer',
  refused_builder_handoff: 'a refused builder handoff',
};

/** "E2E change required" entries: changes to existing specs the tester makes in the Test stage. Hidden when there are none. */
export function E2eChangesPanel({ entries }: { entries: readonly E2eChangeEntry[] | undefined }) {
  if (!entries || entries.length === 0) return null;
  return (
    <Panel>
      <div data-testid="e2e-changes-panel" className="flex flex-col gap-2">
        <h2 className="text-lg font-semibold text-fg">E2E changes required</h2>
        <p className="text-sm text-muted">
          Builders never change E2E specs: the tester makes these changes in the Test stage.
        </p>
        <ol className="flex list-decimal flex-col gap-2 pl-5">
          {entries.map((e) => {
            const status = STATUS[e.status];
            return (
              <li key={e.id} data-testid="e2e-change" data-status={e.status} className="text-sm text-fg">
                <div className="flex flex-wrap items-center gap-2">
                  {e.paths.map((p) => (
                    <code key={p} className="text-xs">
                      {p}
                    </code>
                  ))}
                  <Badge tone={status.tone}>{status.label}</Badge>
                  {e.status === 'made' && e.commit && (
                    <code className="text-xs text-muted" data-testid="e2e-change-commit">
                      {e.commit.slice(0, 10)}
                    </code>
                  )}
                </div>
                <p className="whitespace-pre-wrap">{e.change}</p>
                {e.status === 'not_made' && e.why && (
                  <p className="text-muted" data-testid="e2e-change-why">
                    Not made: {e.why}
                  </p>
                )}
                <p className="text-xs text-muted">Recorded by {SOURCE[e.source]}</p>
              </li>
            );
          })}
        </ol>
      </div>
    </Panel>
  );
}
