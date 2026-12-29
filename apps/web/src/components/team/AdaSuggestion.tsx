import { type DeskItemDto, withCeoName } from '@aom/shared';
import { useCeoName } from '../ceo/useCeoName.ts';
import { Avatar, Button, ButtonLink, Panel, Skeleton } from '../ui.tsx';
import {
  ADA_NOBODY,
  ADA_TESTER,
  adaFits,
  FITS_PROJECTS,
  HIRE_A_TESTER,
  OPEN_ON_DESK,
  SUGGESTION_FAILED,
  testerWait,
  YOUR_TESTERS,
} from './words.ts';

export interface HirePrefill {
  roleKey: string;
  seniority: string;
  projectId: string;
}

/** What Ada suggests, from the open Desk items the server already raised. Newest first; nothing here asks a model. */
export type Suggestion =
  | { kind: 'hire'; item: DeskItemDto }
  | { kind: 'tester'; item: DeskItemDto }
  | { kind: 'none' };

export function suggestionOf(items: ReadonlyArray<DeskItemDto>): Suggestion {
  const open = items.filter((i) => i.status === 'open');
  const hire = open.find((i) => i.subkind === 'ceo_recommendation' && i.data?.actionClass === 'agent.hire');
  if (hire) return { kind: 'hire', item: hire };
  const tester = open.find((i) => i.subkind === 'tester_bottleneck');
  if (tester) return { kind: 'tester', item: tester };
  return { kind: 'none' };
}

const firstParagraph = (s: string) => s.split(/\n\s*\n/)[0]?.trim() ?? '';

export function AdaSuggestion({
  face,
  loading,
  error,
  onRetry,
  items,
  projectNames,
  testerNames,
  onHireTester,
}: {
  face: React.ReactNode;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  items: ReadonlyArray<DeskItemDto>;
  /** The names of the organization's projects (the "this crew fits" line). */
  projectNames: string[];
  /** The active testers allowed on the project the alert is about. */
  testerNames: (projectId: string | null) => string[];
  onHireTester: (prefill: HirePrefill | null) => void;
}) {
  const ceoName = useCeoName();
  let state = 'none';
  let head: string = withCeoName(ADA_NOBODY, ceoName);
  let text: React.ReactNode = projectNames.length === 1 ? adaFits(projectNames[0] ?? '') : FITS_PROJECTS;
  let action: React.ReactNode = null;
  if (loading) {
    state = 'loading';
  } else if (error) {
    state = 'failed';
    head = withCeoName(SUGGESTION_FAILED, ceoName);
    text = null;
    action = (
      <Button size="sm" onClick={onRetry}>
        Try again
      </Button>
    );
  } else {
    const s = suggestionOf(items);
    if (s.kind === 'hire') {
      state = 'hire';
      head = s.item.title;
      text = firstParagraph(s.item.body);
      action = (
        <ButtonLink to={`/desk#desk-item-${s.item.id}`} size="sm">
          {OPEN_ON_DESK}
        </ButtonLink>
      );
    } else if (s.kind === 'tester') {
      state = 'tester';
      head = withCeoName(ADA_TESTER, ceoName);
      const names = testerNames(s.item.projectId);
      text = testerWait(names.length ? names.join(', ') : YOUR_TESTERS);
      const projectId = s.item.projectId;
      action = (
        <Button
          variant="primary"
          size="sm"
          onClick={() =>
            onHireTester(projectId ? { roleKey: 'tester', seniority: 'junior', projectId } : null)
          }
        >
          {HIRE_A_TESTER}
        </Button>
      );
    }
  }
  return (
    <Panel className="flex items-start gap-3" data-testid="ada-suggestion">
      <span data-state={state} className="sr-only" data-testid="ada-state">
        {state}
      </span>
      {face ?? <Avatar name={ceoName} size={40} />}
      <div className="min-w-0 flex-1">
        {loading ? (
          <Skeleton className="h-5 w-3/4" />
        ) : (
          <>
            <p className="font-semibold text-fg">{head}</p>
            {text && <p className="mt-0.5 text-sm text-muted">{text}</p>}
            {action && <div className="mt-2">{action}</div>}
          </>
        )}
      </div>
    </Panel>
  );
}
