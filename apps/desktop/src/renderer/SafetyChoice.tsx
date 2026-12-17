import { presetName, type SafetyPreset, SAFETY_CHOICE_WORDS as W } from '@aom/shared';
import { useState } from 'react';
import type { SafetyStepView } from '../core/safety-step.ts';

/**
 * fr-06: one explicit click between Balanced and Strict. Nothing is selected when it opens, nothing has focus, and the
 * selection lives only in this window: a reload or reopen starts with nothing selected. Continue sends the clicked one.
 */
export function SafetyChoice({
  view,
  onChoose,
}: {
  view: SafetyStepView;
  onChoose: (preset: SafetyPreset) => void;
}) {
  const [picked, setPicked] = useState<SafetyPreset | null>(null);
  const [modal, setModal] = useState(false);
  if (view.state !== 'choose' && view.state !== 'failed' && view.state !== 'saving') return null;
  const saving = view.state === 'saving';
  const preview = view.safety.preview;
  const option = (p: SafetyPreset, text: string, chip?: string) => (
    <button
      type="button"
      className="safety-option"
      aria-pressed={picked === p}
      disabled={saving}
      onClick={() => setPicked(p)}
    >
      <span className="rad" aria-hidden="true" />
      <span className="body">
        <strong>{presetName(p)}</strong>
        {chip && <span className="chip">{chip}</span>}
        <span className="detail">{text}</span>
      </span>
    </button>
  );
  return (
    <div className="safety-choice" data-testid="safety-choice">
      {option('balanced', W.balanced.text, W.balanced.chip)}
      {option('strict', W.strict.text)}
      <button type="button" className="link" onClick={() => setModal(true)}>
        {W.seeSettings}
      </button>
      <button
        type="button"
        className="primary"
        disabled={!picked || saving}
        onClick={() => {
          if (picked) onChoose(picked);
        }}
      >
        {W.continue}
      </button>
      {modal && (
        <div className="scrim">
          <div role="dialog" aria-modal="true" aria-label={W.modalTitle} className="modal">
            <h2>{W.modalTitle}</h2>
            <table>
              <thead>
                <tr>
                  <th scope="col">Setting</th>
                  <th scope="col" className={picked === 'balanced' ? 'chosen' : undefined}>
                    {W.balanced.name}
                  </th>
                  <th scope="col" className={picked === 'strict' ? 'chosen' : undefined}>
                    {W.strict.name}
                  </th>
                </tr>
              </thead>
              <tbody>
                {(preview?.balanced ?? view.safety.rows).map((r, i) => (
                  <tr key={r.id}>
                    <th scope="row">{r.label}</th>
                    <td>{preview ? r.value : ''}</td>
                    <td>{preview?.strict[i]?.value ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="note">{W.modalNote}</p>
            <button type="button" onClick={() => setModal(false)}>
              {W.close}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
