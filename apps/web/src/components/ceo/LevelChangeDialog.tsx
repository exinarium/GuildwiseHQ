import {
  INVOLVEMENT_KIND_WORDS,
  INVOLVEMENT_LEVEL_WORDS,
  type InvolvementKind,
  type LevelChangePlan,
  INVOLVEMENT_SHEET as S,
  withCeoName,
} from '@aom/shared';
import { useState } from 'react';
import { Button, Dialog } from '../ui.tsx';
import { useCeoName } from './useCeoName.ts';

const labels = (kinds: InvolvementKind[]): string =>
  kinds.map((k) => INVOLVEMENT_KIND_WORDS[k].label).join(', ');

/**
 * The level-change sheet (GW2-07 7.2, board inv-05). Confirming is the owner's confirmation for giving Ada more freedom.
 * (If GW2-06 question 4 asks for a passkey, it is added in `onConfirm` of the caller: the one place.)
 */
export function LevelChangeDialog({
  plan,
  pending,
  onConfirm,
  onCancel,
}: {
  plan: LevelChangePlan;
  pending: boolean;
  onConfirm: (keep: string[]) => void;
  onCancel: () => void;
}) {
  const [keep, setKeep] = useState<string[]>([]);
  const ceoName = useCeoName();
  const n = (s: string) => withCeoName(s, ceoName);
  const title = INVOLVEMENT_LEVEL_WORDS[plan.to].title;
  const { nowAskYou, nowAdaDecides } = plan.diff(keep);
  const goWithOn = !plan.goWith.from && plan.goWith.to;
  const toggle = (id: string) =>
    setKeep((cur) => (cur.includes(id) ? cur.filter((k) => k !== id) : [...cur, id]));

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onCancel();
      }}
      title={n(S.title(title))}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {n(S.cancel)}
          </Button>
          <Button variant="primary" loading={pending} onClick={() => onConfirm(keep)}>
            {n(S.confirm(title))}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm" data-testid="level-change-sheet">
        {plan.to === 'hands_on' && <p>{n(S.handsOnLine)}</p>}
        {(nowAskYou.length > 0 || plan.to === 'hands_on') && (
          <div data-testid="sheet-now-ask">
            <p className="font-medium">{n(S.nowAsk)}</p>
            <p className="text-muted">
              {n([labels(nowAskYou), plan.to === 'hands_on' ? S.nowAskExtra : ''].filter(Boolean).join('. '))}
            </p>
          </div>
        )}
        {nowAdaDecides.length > 0 && (
          <div data-testid="sheet-now-decides">
            <p className="font-medium">{n(S.nowDecides)}</p>
            <p className="text-muted">
              {labels(nowAdaDecides)}.{goWithOn ? ` ${n(S.goWithOn)}` : ''}
              {plan.to !== 'hands_on' && !nowAdaDecides.includes('release_production')
                ? ` ${n(S.releaseStays)}`
                : ''}
            </p>
          </div>
        )}
        {plan.staySet.length > 0 && (
          <div data-testid="sheet-stay">
            <p className="font-medium">{n(S.stay)}</p>
            <ul className="text-muted">
              {plan.staySet.map((k) => (
                <li key={k}>{INVOLVEMENT_KIND_WORDS[k].label}: Ask me</li>
              ))}
            </ul>
          </div>
        )}
        {plan.keepChoices.length > 0 && (
          <fieldset data-testid="sheet-keep">
            <legend className="font-medium">{n(S.keep)}</legend>
            <ul className="mt-1 space-y-1">
              {plan.keepChoices.map((c) => (
                <li key={c.id}>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={keep.includes(c.id)} onChange={() => toggle(c.id)} />
                    {n(c.label)}
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        )}
        <p className="text-muted">{n(S.closing)}</p>
      </div>
    </Dialog>
  );
}
