import {
  INVOLVEMENT_KINDS,
  INVOLVEMENT_LEVELS,
  type InvolvementKind,
  type InvolvementLevel,
  involvementPreset,
  SAFETY_CHOICE_WORDS,
  type SwitchValue,
  INVOLVEMENT_WORDS as W,
  withCeoName,
} from '@aom/shared';
import { useState } from 'react';
import {
  ceoNameOf,
  computerNoun,
  devopsOfferShown,
  type InvolvementStepView,
  involvementSetLine,
  involvementWords,
  laterOfferShown,
} from '../core/involvement-step.ts';
import type { SafetyRowView } from '../core/safety-step.ts';

export interface InvolvementAnswer {
  level: InvolvementLevel;
  kinds?: Partial<Record<InvolvementKind, SwitchValue>>;
  goWithRecommendations?: boolean;
  /** Sent only when the row-2 offer was shown (GW2-07 8.1); the runner decides again whether it applies. */
  devopsRequests?: 'auto' | 'ask';
}

/**
 * The row-2 offer (GW2-07 8.1, board inv-01): the callout and "See the 12 settings" with the "Start without asking" /
 * "Ask me first" toggle on the DevOps row. The one version, used by the first computer's question and under a later
 * computer's set line.
 */
export function DevopsOfferCallout({
  levelTitle,
  computer,
  rows,
  auto,
  setAuto,
  busy,
}: {
  levelTitle: string;
  computer: string;
  rows: SafetyRowView[] | undefined;
  auto: boolean;
  setAuto: (auto: boolean) => void;
  busy: boolean;
}) {
  const [rowsOpen, setRowsOpen] = useState(false);
  return (
    <>
      <div className="callout" data-testid="devops-offer">
        <p>{auto ? W.devopsOffer.callout(levelTitle, computer) : W.devopsOffer.closed(computer)}</p>
        <button type="button" className="link" disabled={busy} onClick={() => setRowsOpen(true)}>
          {SAFETY_CHOICE_WORDS.seeSettings}
        </button>
      </div>
      {rowsOpen && (
        <div className="scrim">
          <div role="dialog" aria-modal="true" aria-label={SAFETY_CHOICE_WORDS.modalTitle} className="modal">
            <h2>{SAFETY_CHOICE_WORDS.seeSettings}</h2>
            <ul>
              {(rows ?? []).map((r) => (
                <li key={r.id}>
                  <strong>{r.label}</strong>{' '}
                  {r.id === 'devopsRequests' ? (
                    <>
                      <button type="button" aria-pressed={auto} onClick={() => setAuto(true)}>
                        {W.devopsOffer.auto}
                      </button>
                      <button type="button" aria-pressed={!auto} onClick={() => setAuto(false)}>
                        {W.devopsOffer.ask}
                      </button>{' '}
                      <span className="note">{W.devopsOffer.because(levelTitle)}</span>
                    </>
                  ) : (
                    r.value
                  )}
                </li>
              ))}
            </ul>
            <button type="button" onClick={() => setRowsOpen(false)}>
              {SAFETY_CHOICE_WORDS.close}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * "How involved do you want to be?" (GW2-07 1.1, board inv-01): the three levels with Check-ins preselected, the kinds
 * sheet behind "Change what comes to you", and the always-yours list. Continue sends the answer; "Not now" sends nothing
 * and the organization stays on Check-ins.
 */
export function InvolvementChoice({
  view,
  os = 'linux',
  tooLate = false,
  onChoose,
  onNotNow,
  onDevopsOffer = () => {},
}: {
  view: InvolvementStepView;
  os?: string;
  /** An accepted "Start without asking" that came too late. */
  tooLate?: boolean;
  onChoose: (a: InvolvementAnswer) => void;
  onNotNow: () => void;
  /** A later computer's row-2 answer (only this computer's setting; nothing about the organization). */
  onDevopsOffer?: (a: 'auto' | 'ask') => void;
}) {
  const [level, setLevel] = useState<InvolvementLevel>('check_ins');
  const [kinds, setKinds] = useState<Record<InvolvementKind, SwitchValue>>({
    ...involvementPreset('check_ins').kinds,
  });
  const [sheet, setSheet] = useState(false);
  // inv-01: the row becomes "Start without asking" unless the owner switches it back in the 12 settings
  const [devopsAuto, setDevopsAuto] = useState(true);
  const computer = computerNoun(os);
  if (view.state === 'set')
    return (
      <>
        <p className="note" data-testid="involvement-set">
          {involvementSetLine(view)}
        </p>
        {laterOfferShown(view) && (
          <div className="safety-choice" data-testid="devops-offer-later">
            <DevopsOfferCallout
              levelTitle={W.levels[view.level].title}
              computer={computer}
              rows={view.rows}
              auto={devopsAuto}
              setAuto={setDevopsAuto}
              busy={false}
            />
            {view.detail && (
              <div className="callout" role="alert">
                <strong>{involvementWords.failedTitle}</strong> {view.detail}
              </div>
            )}
            <button
              type="button"
              className="primary"
              onClick={() => onDevopsOffer(devopsAuto ? 'auto' : 'ask')}
            >
              {W.continue}
            </button>
          </div>
        )}
        {tooLate && (
          <p className="note" data-testid="devops-offer-too-late">
            {W.devopsOffer.tooLate(computer)}
          </p>
        )}
      </>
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
  const offered = view.state === 'saving' ? null : (view.devopsOffer ?? undefined);
  const shown = devopsOfferShown(offered ?? undefined, level, kinds);
  const levelTitle = W.levels[level].title;
  const rows = view.state === 'saving' ? undefined : view.rows;
  // the organization's own CEO name in the shared words (Ada without one); never applied to organization names
  const t = (s: string) => withCeoName(s, ceoNameOf(view));
  return (
    <div className="safety-choice" data-testid="involvement-choice">
      <h3>{W.question}</h3>
      <p className="note">{t(W.subline)}</p>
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
            <span className="detail">{t(W.levels[l].line)}</span>
          </span>
        </button>
      ))}
      {level !== 'hands_on' && (
        <p className="note">
          {t(W.asksYouAbout)} {asked.length ? asked.map((k) => W.kindLabel[k]).join(', ') : t(W.nothingAsked)}
        </p>
      )}
      <button type="button" className="link" disabled={busy} onClick={() => setSheet(true)}>
        {W.change}
      </button>
      <div className="note">
        <strong>{W.alwaysYours}</strong> ({W.alwaysYoursNote})
        <ul>
          {W.alwaysYoursLines.map((l) => (
            <li key={l}>{t(l)}</li>
          ))}
        </ul>
      </div>
      {shown === 'offer' && (
        <DevopsOfferCallout
          levelTitle={levelTitle}
          computer={computer}
          rows={rows}
          auto={devopsAuto}
          setAuto={setDevopsAuto}
          busy={busy}
        />
      )}
      {shown === 'strict' && (
        <div className="callout" role="note" data-testid="devops-offer-strict">
          <p>{t(W.devopsOffer.strictNote)}</p>
          <p className="note">{W.devopsOffer.strictSub}</p>
        </div>
      )}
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
            ...(shown === 'offer'
              ? { devopsRequests: devopsAuto ? ('auto' as const) : ('ask' as const) }
              : {}),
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
                      {kinds[k] === 'ada' ? t(W.ada) : W.askMe}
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
