import { MAINTENANCE_WORDS as W } from '@aom/shared';
import type { SafetyStepView } from '../core/safety-step.ts';

/**
 * The maintenance permission in the setup window, once the safety choice is made: what it is and its state per
 * organization. Read only: it is switched on only in Settings on this computer, with the approval passkey.
 */
export function MaintenanceNote({ view }: { view: SafetyStepView }) {
  if (view.state !== 'done' || !view.maintenance?.length) return null;
  const anyOff = view.maintenance.some((m) => !m.on);
  return (
    <div className="maintenance-note" data-testid="maintenance-note">
      <strong>{W.title}</strong>
      <p className="detail">{W.line}</p>
      <p className="detail">{W.bounds}</p>
      <p className="detail">{W.switchOff}</p>
      <ul>
        {view.maintenance.map((m) => (
          <li key={m.orgId}>
            {m.orgName}: {m.on ? W.on : W.off}
          </li>
        ))}
      </ul>
      {anyOff && <p className="detail">{W.setupDefault}</p>}
    </div>
  );
}
