import {
  type AiSeats,
  CREW_PRESETS,
  type CrewId,
  type CrewPreset,
  DEVOPS_FALLBACK,
  devopsNameOr,
  seatCheck,
  withCeoName,
} from '@aom/shared';
import { useCeoName } from '../ceo/useCeoName.ts';
import { cx } from '../ui/cx.ts';
import {
  ADAS_PICK,
  crewSummaryText,
  DEVOPS_DOES,
  DEVOPS_NOTE,
  DEVOPS_TITLE,
  OVER_PLAN_CHIP,
  OVER_PLAN_SUMMARY,
  PICK_CREW_LABEL,
} from './words.ts';

/** "Product crew: 5 agents and Forge" (the DevOps engineer's name), with " · more than your plan runs at once" when the crew is over the plan. */
export function crewSummary(preset: CrewPreset, over: boolean, devops = DEVOPS_FALLBACK): string {
  return crewSummaryText(preset.name, preset.slots.length, devops) + (over ? OVER_PLAN_SUMMARY : '');
}

const Initials = ({ text }: { text: string }) => (
  <span
    aria-hidden="true"
    className="inline-flex size-7 items-center justify-center rounded-full bg-brand-soft text-xs font-semibold text-brand-soft-fg"
  >
    {text}
  </span>
);

/**
 * The three crews (boards np-04, w-16): pick one, see who is in it. Reads the one shared definition; the seat check only
 * warns when the AI plan's seat count is known.
 */
export function CrewPicker({
  value,
  onChange,
  seats,
  computerName,
  devopsName,
  disabled,
}: {
  value: CrewId;
  onChange: (id: CrewId) => void;
  seats: AiSeats;
  /** The computer the crew works on: "DevOps, comes with {computer}". */
  computerName?: string;
  /** The DevOps engineer's own name when there is one; else "the DevOps engineer". */
  devopsName?: string;
  disabled?: boolean;
}) {
  const chosen = CREW_PRESETS.find((c) => c.id === value) ?? (CREW_PRESETS[0] as CrewPreset);
  const chosenOver = seatCheck(chosen, seats) === 'over';
  const devops = devopsNameOr(devopsName);
  const ceoName = useCeoName();
  return (
    <div data-testid="crew-picker" className="flex flex-col gap-3">
      <div role="radiogroup" aria-label={PICK_CREW_LABEL} className="flex flex-col gap-2">
        {CREW_PRESETS.map((c) => {
          const over = seatCheck(c, seats) === 'over';
          const on = c.id === value;
          return (
            <label
              key={c.id}
              data-testid={`crew-option-${c.id}`}
              className={cx(
                'flex cursor-pointer flex-col gap-1 rounded-control border p-3 text-sm',
                on ? 'border-brand bg-brand-soft/40' : 'border-line bg-surface',
                disabled && 'cursor-not-allowed opacity-70',
              )}
            >
              <span className="flex flex-wrap items-center gap-2">
                <input
                  type="radio"
                  name="crew"
                  value={c.id}
                  checked={on}
                  disabled={disabled}
                  onChange={() => onChange(c.id)}
                />
                <span className="font-semibold text-fg">{c.name}</span>
                {c.adasPick && (
                  <span className="rounded-full bg-brand-soft px-2 py-0.5 text-xs text-brand-soft-fg">
                    {withCeoName(ADAS_PICK, ceoName)}
                  </span>
                )}
                {over && (
                  <span
                    data-testid={`crew-over-${c.id}`}
                    className="rounded-full bg-warning-soft px-2 py-0.5 text-xs text-warning-soft-fg"
                  >
                    {OVER_PLAN_CHIP}
                  </span>
                )}
              </span>
              <span className="text-muted">
                {c.whenToUse}
                {over && c.overNote ? ` ${c.overNote}` : ''}
              </span>
              <span className="flex gap-1" aria-hidden="true">
                {c.slots.slice(0, 5).map((s) => (
                  <Initials key={s.slot} text={s.initials} />
                ))}
              </span>
            </label>
          );
        })}
      </div>
      <p data-testid="crew-summary" className="text-sm font-medium text-fg">
        {crewSummary(chosen, chosenOver, devops)}
      </p>
      <ul data-testid="crew-roles" className="flex flex-col gap-1.5 text-sm">
        {chosen.slots.map((s) => (
          <li key={s.slot} className="flex items-start gap-2">
            <Initials text={s.initials} />
            <span>
              <span className="font-medium text-fg">{s.name}</span>
              <span className="text-muted">
                {' '}
                · {s.title}. {s.does}
              </span>
            </span>
          </li>
        ))}
        <li className="flex items-start gap-2" data-testid="crew-devops">
          <Initials text={devops.slice(0, 1)} />
          <span>
            <span className="font-medium text-fg">{devops}</span>
            <span className="text-muted">
              {' '}
              · {DEVOPS_TITLE(computerName ?? 'this computer')}. {DEVOPS_DOES} {DEVOPS_NOTE}
            </span>
          </span>
        </li>
      </ul>
    </div>
  );
}
