import {
  INVOLVEMENT_KIND_LABEL,
  INVOLVEMENT_KINDS,
  INVOLVEMENT_LABEL,
  INVOLVEMENT_LEVELS,
  INVOLVEMENT_WORDS,
  type InvolvementKind,
  type InvolvementLevel,
  involvementPreset,
  type SwitchValue,
  withCeoName,
} from '@aom/shared';
import { useState } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { useChooseFirstInvolvement } from '../api/queries/ceo.ts';
import { useSetupChecklist } from '../api/queries/setup.ts';
import { useCeoName } from '../components/ceo/useCeoName.ts';
import { SetupFrame } from '../components/setup/SetupFrame.tsx';
import { ErrorBox, PageSkeleton } from '../components/ui.tsx';
import { usePageTitle } from '../lib/usePageTitle.ts';

const W = INVOLVEMENT_WORDS;

/**
 * `/start/involvement`: "How involved do you want to be?" (GW2-07 1.1, boards inv-01 and inv-02). Check-ins is
 * preselected. Continue saves the answer once; "Not now" saves nothing and the organization stays on Check-ins.
 */
export function SetupInvolvement() {
  usePageTitle('How involved do you want to be?');
  const nav = useNavigate();
  const q = useSetupChecklist(true, { live: true });
  const save = useChooseFirstInvolvement();
  const [level, setLevel] = useState<InvolvementLevel>('check_ins');
  const [kinds, setKinds] = useState<Partial<Record<InvolvementKind, SwitchValue>>>({});
  const [sheet, setSheet] = useState(false);
  const ceoName = useCeoName();
  const n = (s: string) => withCeoName(s, ceoName);

  if (q.isPending)
    return (
      <SetupFrame>
        <PageSkeleton label="Loading setup" />
      </SetupFrame>
    );
  if (q.isError)
    return (
      <SetupFrame>
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      </SetupFrame>
    );
  const step = q.data?.hub?.steps.find((s) => s.id === 'involvement');
  // Only the Owner of an organization that has not chosen is asked; everyone else goes back to the hub.
  if (!step) return <Navigate to="/start" replace />;
  if (step.state === 'done')
    return (
      <SetupFrame>
        <p data-testid="involvement-set" className="text-base text-fg">
          {n(W.setLine(step.values.involvementLevel ?? 'check_ins', 'your organization'))}
        </p>
      </SetupFrame>
    );

  const preset = involvementPreset(level);
  const switchOf = (k: InvolvementKind): SwitchValue => kinds[k] ?? preset.kinds[k];
  const asked = INVOLVEMENT_KINDS.filter((k) => switchOf(k) === 'owner');
  const pick = (l: InvolvementLevel) => {
    setLevel(l);
    setKinds({});
  };
  const toggle = (k: InvolvementKind) => {
    if (k === 'release_production') return;
    const next: SwitchValue = switchOf(k) === 'ada' ? 'owner' : 'ada';
    setKinds((cur) => {
      const copy = { ...cur };
      if (next === preset.kinds[k]) delete copy[k];
      else copy[k] = next;
      return copy;
    });
  };
  const goHome = () => nav('/start');
  const onContinue = () =>
    save.mutate({ level, ...(Object.keys(kinds).length ? { kinds } : {}) }, { onSuccess: goHome });

  return (
    <SetupFrame>
      <div data-testid="setup-involvement">
        <h1 className="text-2xl font-semibold tracking-tight text-fg">{n(W.question)}</h1>
        <p className="mt-1 text-base text-muted">{n(W.subline)}</p>
        <div role="radiogroup" aria-label={n(W.question)} className="mt-6 space-y-3">
          {INVOLVEMENT_LEVELS.map((l) => (
            <label
              key={l}
              className={`block cursor-pointer rounded-card border p-4 ${level === l ? 'border-brand bg-brand-soft' : 'border-line bg-surface'}`}
            >
              <input
                type="radio"
                name="involvement-level"
                value={l}
                checked={level === l}
                onChange={() => pick(l)}
                className="mr-2"
              />
              <span className="font-semibold text-fg">{INVOLVEMENT_LABEL[l]}</span>
              {l === 'check_ins' && <span className="ml-2 text-sm text-muted">{n(W.mostStartHere)}</span>}
              <span className="mt-1 block text-sm text-muted">{n(W.levels[l].line)}</span>
            </label>
          ))}
        </div>
        {level !== 'hands_off' && (
          <p className="mt-4 text-sm text-fg" data-testid="involvement-asked">
            {n(W.asksYouAbout)} {asked.map((k) => INVOLVEMENT_KIND_LABEL[k]).join(', ')}
          </p>
        )}
        <button
          type="button"
          className="mt-2 text-sm font-medium text-brand underline"
          onClick={() => setSheet(true)}
        >
          {W.change}
        </button>
        {sheet && (
          <section
            role="dialog"
            aria-label={W.change}
            className="mt-4 rounded-card border border-line bg-surface p-4"
          >
            <ul className="divide-y divide-line">
              {INVOLVEMENT_KINDS.map((k) => (
                <li key={k} className="flex items-center justify-between gap-3 py-2">
                  <span>
                    <span className="block text-sm font-medium text-fg">{INVOLVEMENT_KIND_LABEL[k]}</span>
                    <span className="block text-sm text-muted">{n(W.kindLines[k])}</span>
                  </span>
                  <button
                    type="button"
                    aria-label={`${INVOLVEMENT_KIND_LABEL[k]}: ${n(switchOf(k) === 'ada' ? W.ada : W.askMe)}`}
                    disabled={k === 'release_production'}
                    onClick={() => toggle(k)}
                    className="h-8 shrink-0 rounded-control border border-control px-3 text-sm"
                  >
                    {n(switchOf(k) === 'ada' ? W.ada : W.askMe)}
                    {k === 'release_production' ? ' 🔒' : ''}
                  </button>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-sm text-muted">{n(W.neverAsked)}</p>
            <button
              type="button"
              className="mt-3 h-9 rounded-control border border-control px-3 text-sm"
              onClick={() => setSheet(false)}
            >
              {W.done}
            </button>
          </section>
        )}
        <section className="mt-6 rounded-card border border-line bg-surface p-4">
          <h2 className="font-semibold text-fg">
            {n(W.alwaysYours)} <span className="text-sm font-normal text-muted">{n(W.alwaysYoursNote)}</span>
          </h2>
          <ul className="mt-2 space-y-1 text-sm text-muted">
            {W.alwaysYoursLines.map((t) => (
              <li key={t}>🔒 {n(t)}</li>
            ))}
          </ul>
        </section>
        {save.isError && (
          <p role="alert" className="mt-4 text-sm text-danger">
            {W.failed}
          </p>
        )}
        <div className="mt-6 flex gap-3">
          <button
            type="button"
            disabled={save.isPending}
            onClick={onContinue}
            className="h-10 rounded-control bg-brand px-4 text-sm font-medium text-brand-fg"
          >
            {W.continue}
          </button>
          <button
            type="button"
            onClick={goHome}
            className="h-10 rounded-control border border-control px-4 text-sm text-fg"
          >
            {W.notNow}
          </button>
        </div>
      </div>
    </SetupFrame>
  );
}
