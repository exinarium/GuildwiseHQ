import {
  INVOLVEMENT_KINDS,
  INVOLVEMENT_LEVELS,
  type InvolvementKind,
  type InvolvementLevel,
  involvementPreset,
  type SwitchValue,
  INVOLVEMENT_WORDS as W,
} from '@aom/shared';
import { useState } from 'react';
import { type InvolvementStepView, involvementSetLine, involvementWords } from '../core/involvement-step.ts';

export interface InvolvementAnswer {
  level: InvolvementLevel;
  kinds?: Partial<Record<InvolvementKind, SwitchValue>>;
  goWithRecommendations?: boolean;
}

/**
 * "How involved do you want to be?" (GW2-07 1.1, board inv-01): the three levels with Check-ins preselected, the kinds
 * sheet behind "Change what comes to you", and the always-yours list. Continue sends the answer; "Not now" sends nothing
 * and the organization stays on Check-ins.
 */
export function InvolvementChoice({
  view,
  onChoose,
  onNotNow,
}: {
  view: InvolvementStepView;
  onChoose: (a: InvolvementAnswer) => void;
  onNotNow: () => void;
}) {
  const [level, setLevel] = useState<InvolvementLevel>('check_ins');
  const [kinds, setKinds] = useState<Record<InvolvementKind, SwitchValue>>({
    ...involvementPreset('check_ins').kinds,
  });
  const [sheet, setSheet] = useState(false);
  if (view.state === 'set')
    return (
      <p className="note" data-testid="involvement-set">
        {involvementSetLine(view)}
      </p>
    );
  if (view.state !== 'choose' && view.state !== 'failed' && view.state !== 'saving') return null;
  const busy = view.state === 'saving';
  const preset = involvementPreset(level);
  const asked = INVOLVEMENT_KINDS.filter((k) => kinds[k] === 'owner');
  const pick = (l: InvolvementLevel) => {
    // changing the level resets the kinds to that level's preset
    setLevel(l);
    setKinds({ ...involvementPreset(l).kinds });
  };
  const handSet = INVOLVEMENT_KINDS.filter((k) => kinds[k] !== preset.kinds[k]);
  return (
    <div className="safety-choice" data-testid="involvement-choice">
      <h3>{W.question}</h3>
      <p className="note">{W.subline}</p>
      {INVOLVEMENT_LEVELS.map((l) => (
        <button
          key={l}
          type="button"
          className="safety-option"
          aria-pressed={level === l}
          disabled={busy}
          onClick={() => pick(l)}
        >
          <span className="rad" aria-hidden="true" />
          <span className="body">
            <strong>{W.levels[l].title}</strong>
            {l === 'check_ins' && <span className="chip">{W.mostStartHere}</span>}
            <span className="detail">{W.levels[l].line}</span>
          </span>
        </button>
      ))}
      {level !== 'hands_on' && (
        <p className="note">
          {W.asksYouAbout} {asked.length ? asked.map((k) => W.kindLabel[k]).join(', ') : W.nothingAsked}
        </p>
      )}
      <button type="button" className="link" disabled={busy} onClick={() => setSheet(true)}>
        {W.change}
      </button>
      <div className="note">
        <strong>{W.alwaysYours}</strong> ({W.alwaysYoursNote})
        <ul>
          {W.alwaysYoursLines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </div>
      {busy && (
        <p className="note" role="status" data-testid="involvement-saving">
          {involvementWords.saving}
        </p>
      )}
      {view.state === 'failed' && (
        <div className="callout" role="alert">
          <strong>{involvementWords.failedTitle}</strong> {view.detail || W.failed}
        </div>
      )}
      <button
        type="button"
        className="primary"
        disabled={busy}
        onClick={() =>
          onChoose({
            level,
            ...(handSet.length ? { kinds: Object.fromEntries(handSet.map((k) => [k, kinds[k]])) } : {}),
          })
        }
      >
        {view.state === 'failed' ? involvementWords.tryAgain : W.continue}
      </button>
      <button type="button" className="link" disabled={busy} onClick={onNotNow}>
        {W.notNow}
      </button>
      {sheet && (
        <div className="scrim">
          <div role="dialog" aria-modal="true" aria-label={W.change} className="modal">
            <h2>{W.change}</h2>
            <ul>
              {INVOLVEMENT_KINDS.map((k) => (
                <li key={k}>
                  <strong>{W.kindLabel[k]}</strong> {W.kindLines[k]}{' '}
                  {k === 'release_production' ? (
                    <span className="chip">{W.askMe} 🔒</span>
                  ) : (
                    <button
                      type="button"
                      aria-pressed={kinds[k] === 'ada'}
                      onClick={() => setKinds({ ...kinds, [k]: kinds[k] === 'ada' ? 'owner' : 'ada' })}
                    >
                      {kinds[k] === 'ada' ? W.ada : W.askMe}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <p className="note">{W.neverAsked}</p>
            <button type="button" onClick={() => setSheet(false)}>
              {W.done}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
