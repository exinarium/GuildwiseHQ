/**
 * "Start from a stack" on `/new`: every starter in the stack catalogue, by name. Picking one opens the same plan screen
 * with Built with and the tools filled in from that catalogue entry. The list comes only from the catalogue.
 */
import { type PlanDraftDto, STARTERS } from '@aom/shared';
import { Button, ErrorBox } from '../../components/ui.tsx';
import { B_BACK } from './bring-in-words.ts';
import { useSendPlanSource } from './NewProject.tsx';
import { W_STARTER_LEAD, W_STARTER_TITLE } from './words.ts';

export function StarterPick({
  draft,
  onDone,
  onBack,
}: {
  draft: PlanDraftDto | null | undefined;
  onDone: () => void;
  onBack: () => void;
}) {
  const { send, busy, error } = useSendPlanSource(draft, onDone);
  return (
    <section className="flex flex-col gap-5" data-testid="plan-starter-pick">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-fg">{W_STARTER_TITLE}</h1>
        <p className="text-muted">{W_STARTER_LEAD}</p>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {STARTERS.map((s) => (
          <Button
            key={s.id}
            variant="secondary"
            disabled={busy}
            onClick={() => void send({ kind: 'starter', starterId: s.id })}
            data-testid={`plan-starter-${s.id}`}
            className="h-auto flex-col items-start gap-0.5 py-2 text-left"
          >
            <span className="font-semibold">{s.name}</span>
            <span className="text-xs font-normal text-muted">{s.tag}</span>
          </Button>
        ))}
      </div>
      {error && <ErrorBox error={error} />}
      <div className="flex justify-start">
        <Button variant="ghost" onClick={onBack} type="button" data-testid="plan-starter-back">
          {B_BACK}
        </Button>
      </div>
    </section>
  );
}
