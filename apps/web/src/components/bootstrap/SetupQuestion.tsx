import {
  BOOTSTRAP_WORDS,
  type BootstrapJobDto,
  type BootstrapStepKey,
  DESK_SUBKIND,
  type DeskItemDto,
  refusedToolText,
} from '@aom/shared';
import { useQueryClient } from '@tanstack/react-query';
import { bootstrapKey } from '../../api/queries/bootstrap.ts';
import { SetupAnswerControls } from '../desk/SetupAnswerControls.tsx';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * The plain words of one setup question: what is asked, why, and the refusal sentence. A Not now stops the setup only
 * for a tool the tools step waits on while the starter needs it; a tool the test copy waits on only leaves the test copy
 * out, and the setup goes on to Ready.
 */
export function setupQuestionWords(
  item: DeskItemDto,
  job: Pick<BootstrapJobDto, 'projectName' | 'computer' | 'toolsNeededBy'>,
  stepKey?: BootstrapStepKey,
): { title: string; why: string; computer: string; refused: string } {
  const d = item.data ?? {};
  const computer = item.hold?.workstationName ?? (str(d.workstationName) || job.computer);
  if (item.kind === 'tool') {
    const label = str(d.toolLabel) || str(d.toolId) || 'a tool';
    return {
      title: BOOTSTRAP_WORDS.questionTool(label, str(d.toolVersion), computer),
      why: BOOTSTRAP_WORDS.whyToolSetup(label),
      computer,
      refused: refusedToolText(label, stepKey === 'tools' ? job.toolsNeededBy : undefined),
    };
  }
  if (item.subkind === DESK_SUBKIND.workstationHold)
    return {
      title: BOOTSTRAP_WORDS.questionEnvironment(job.projectName, computer),
      why: item.hold?.summary || BOOTSTRAP_WORDS.whyEnvironment,
      computer,
      refused: BOOTSTRAP_WORDS.refusedEnvironment(computer),
    };
  return {
    title: item.title,
    why: item.body,
    computer,
    refused: BOOTSTRAP_WORDS.refusedEnvironment(computer),
  };
}

export const setupQuestionHeadingId = (id: string) => `setup-question-${id}`;

/**
 * One question the setup waits on, in its step row: the same Desk item, answered with the same buttons and rights as on
 * the Desk. The heading takes focus when a new question arrives (see BootstrapStepList).
 */
export function SetupQuestion({
  item,
  job,
  stepKey,
}: {
  item: DeskItemDto;
  job: Pick<BootstrapJobDto, 'id' | 'projectName' | 'computer' | 'toolsNeededBy'>;
  /** The step whose row shows the question. */
  stepKey: BootstrapStepKey;
}) {
  const qc = useQueryClient();
  const w = setupQuestionWords(item, job, stepKey);
  return (
    <section
      className="mt-2 flex flex-col gap-2 rounded-card border border-line bg-surface-2 p-3"
      aria-labelledby={setupQuestionHeadingId(item.id)}
      data-testid="bootstrap-question"
      data-item-id={item.id}
    >
      <h3 id={setupQuestionHeadingId(item.id)} tabIndex={-1} className="break-words font-semibold text-fg">
        {w.title}
      </h3>
      <p className="break-words text-sm text-muted">{w.why}</p>
      <p className="text-sm text-muted" data-testid="bootstrap-question-computer">
        {BOOTSTRAP_WORDS.onComputer(w.computer)}
        {item.levelText ? ` · ${item.levelText}` : ''}
      </p>
      <SetupAnswerControls
        item={item}
        computer={w.computer}
        refusedText={w.refused}
        onAnswered={() => void qc.invalidateQueries({ queryKey: bootstrapKey(job.id) })}
      />
    </section>
  );
}
