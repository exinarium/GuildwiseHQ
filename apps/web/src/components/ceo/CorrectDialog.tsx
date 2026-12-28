import { type CompensationResult, DECIDED_FOR_YOU, withCeoName } from '@aom/shared';
import { useState } from 'react';
import { useCorrectCeo, useCorrectionOffer } from '../../api/queries/ceo-chat.ts';
import { Button, Callout, Dialog, ErrorBox, TextArea } from '../ui.tsx';
import { CompensationOfferBox, CompensationResultView } from './CompensationOffer.tsx';
import { useCeoName } from './useCeoName.ts';

/** What is being corrected: one of the ids, plus words for the dialog. */
export interface CorrectTarget {
  actionId?: string;
  orderTurnId?: string;
  chatMessageId?: string;
  deskItemId?: string;
  /** "Release card TOY-4": shown under the title. */
  label: string;
  /** The action has an inverse: offer "Undo it". */
  undoLabel?: string | null;
  /** The "Decided for you" entry this corrects: the correction is recorded against it. */
  involvementDecisionId?: string;
  /** The decision cannot be undone: the dialog says so (GW2-07 4.3). */
  irreversible?: boolean;
  /** "Do this instead": other answers the decision could have taken. */
  instead?: { label: string; action: string; params: Record<string, unknown> }[];
  /** The CEO's configured name, for the words that name the CEO (Ada when not given). */
  ceoName?: string;
}

/**
 * One dialog for every entry point of a correction (chat, Activity, desk, daily report; docs/design/ceo-front-door.md
 * section 7.1): "What should I have done?", "Make it a rule for next time" (on by default) and "Undo it" where the action has
 * an inverse. The server writes the memory at once.
 */
export function CorrectDialog({ target, onClose }: { target: CorrectTarget; onClose: () => void }) {
  const ceoName = useCeoName();
  const correct = useCorrectCeo();
  const [text, setText] = useState('');
  const [makeRule, setMakeRule] = useState(true);
  const [undo, setUndo] = useState(false);
  const [insteadIx, setInsteadIx] = useState(-1);
  const [compensate, setCompensate] = useState(false);
  const [done, setDone] = useState<{
    message: string;
    remedyResult: string | null;
    compensation: CompensationResult | null;
  } | null>(null);
  // The way back for a decision that cannot be undone (GW2-07 4.3): looked up when the dialog opens.
  const offerQuery = useCorrectionOffer({
    actionId: target.actionId,
    involvementDecisionId: target.involvementDecisionId,
    deskItemId: target.deskItemId,
  });
  const offer = offerQuery.data?.offer ?? null;

  const submit = () => {
    if (text.trim().length < 3) return;
    const redo = insteadIx >= 0 ? target.instead?.[insteadIx] : undefined;
    correct.mutate(
      {
        ...(target.actionId ? { actionId: target.actionId } : {}),
        ...(target.orderTurnId ? { orderTurnId: target.orderTurnId } : {}),
        ...(target.chatMessageId ? { chatMessageId: target.chatMessageId } : {}),
        ...(target.deskItemId ? { deskItemId: target.deskItemId } : {}),
        text: text.trim(),
        makeRule,
        ...(target.involvementDecisionId ? { involvementDecisionId: target.involvementDecisionId } : {}),
        remedy: redo ? 'redo' : undo ? 'undo' : 'none',
        ...(offer && !offer.taken && compensate && !redo && !undo ? { compensate: true } : {}),
        ...(redo ? { redo: { action: redo.action, params: redo.params } } : {}),
      },
      {
        onSuccess: (r) =>
          setDone({ message: r.message, remedyResult: r.remedyResult, compensation: r.compensation ?? null }),
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Correct ${target.ceoName ?? ceoName}`}
      description={target.label}
      footer={
        done ? (
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              data-testid="correct-submit"
              loading={correct.isPending}
              disabled={text.trim().length < 3}
              onClick={submit}
            >
              Send correction
            </Button>
          </>
        )
      }
    >
      {done ? (
        <div className="flex flex-col gap-2" data-testid="correct-done">
          <Callout tone="success" role="status">
            {done.message}
          </Callout>
          {done.remedyResult && <p className="text-sm text-muted">{done.remedyResult}</p>}
          {done.compensation && (
            <CompensationResultView result={done.compensation} testId="correct-compensation" />
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {(target.irreversible || offer) && (
            <p className="text-sm text-muted" data-testid="correct-cant-undo">
              {withCeoName(DECIDED_FOR_YOU.cantUndoLead, target.ceoName ?? ceoName)}
            </p>
          )}
          <TextArea
            label="What should I have done?"
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            hint={`In your own words. ${target.ceoName ?? ceoName} keeps it, and corrections come first in everything ${target.ceoName ?? ceoName} does.`}
          />
          {target.involvementDecisionId && text.trim().length >= 3 && (
            <p className="text-sm text-muted" data-testid="correct-will-remember">
              {withCeoName(DECIDED_FOR_YOU.willRemember, target.ceoName ?? ceoName)}
              {text.trim()}
            </p>
          )}
          <label className="flex items-center gap-2 text-sm text-fg">
            <input
              type="checkbox"
              className="size-4"
              checked={makeRule}
              onChange={(e) => setMakeRule(e.target.checked)}
              data-testid="correct-rule"
            />
            Make it a rule for next time
          </label>
          {offer && (
            <CompensationOfferBox
              offer={offer}
              checked={compensate}
              disabled={undo || insteadIx >= 0}
              onChange={(c) => {
                setCompensate(c);
                if (c) {
                  setUndo(false);
                  setInsteadIx(-1);
                }
              }}
              testId="correct-offer"
            />
          )}
          {target.undoLabel !== undefined && target.undoLabel !== null && (
            <label className="flex items-center gap-2 text-sm text-fg">
              <input
                type="checkbox"
                className="size-4"
                checked={undo}
                disabled={compensate}
                onChange={(e) => setUndo(e.target.checked)}
                data-testid="correct-undo"
              />
              Undo it{target.undoLabel ? ` (${target.undoLabel})` : ''}
            </label>
          )}
          {target.instead && target.instead.length > 0 && (
            <label className="flex flex-col gap-1 text-sm text-fg">
              Do this instead
              <select
                className="rounded border border-line bg-surface px-2 py-1"
                value={insteadIx}
                disabled={compensate}
                onChange={(e) => setInsteadIx(Number(e.target.value))}
                data-testid="correct-instead"
              >
                <option value={-1}>Just remember for next time</option>
                {target.instead.map((o, i) => (
                  <option key={o.label} value={i}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <ErrorBox error={correct.error} />
        </div>
      )}
    </Dialog>
  );
}

/** A "Correct" button that opens the dialog for one target. */
export function CorrectButton({
  target,
  label = 'Correct',
  testId,
}: {
  target: CorrectTarget;
  label?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)} {...(testId ? { 'data-testid': testId } : {})}>
        {label}
      </Button>
      {open && <CorrectDialog target={target} onClose={() => setOpen(false)} />}
    </>
  );
}
