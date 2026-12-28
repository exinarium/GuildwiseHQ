import {
  type CeoPolicy,
  changedByYou,
  clonePolicy,
  effectiveSwitch,
  INVOLVEMENT_GO_WITH as GW,
  INVOLVEMENT_ALWAYS_YOURS,
  INVOLVEMENT_ALWAYS_YOURS_ROW,
  INVOLVEMENT_ALWAYS_YOURS_SUB,
  INVOLVEMENT_ALWAYS_YOURS_TITLE,
  INVOLVEMENT_CHANGED_BY_YOU,
  INVOLVEMENT_EXISTING_ORG_LINE,
  INVOLVEMENT_KIND_WORDS,
  INVOLVEMENT_KINDS,
  INVOLVEMENT_KINDS_SUB,
  INVOLVEMENT_KINDS_TITLE,
  INVOLVEMENT_LEVEL_WORDS,
  INVOLVEMENT_LEVELS,
  INVOLVEMENT_QUESTION,
  INVOLVEMENT_TEAM_NOTE,
  type InvolvementKind,
  type InvolvementLevel,
  involvementOf,
  needsConfirm,
  planLevelChange,
  type SwitchValue,
  setGoWith,
  setSwitch,
  INVOLVEMENT_VALUE_WORDS as V,
  withCeoName,
  INVOLVEMENT_EXTRA as X,
} from '@aom/shared';
import { Lock } from 'lucide-react';
import { useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { useCeoPolicy, useSaveCeoPolicy } from '../../api/queries/ceo.ts';
import {
  Badge,
  ButtonLink,
  Callout,
  ConfirmDialog,
  Disclosure,
  ErrorBox,
  PageSkeleton,
  Panel,
  Segmented,
  useToast,
} from '../ui.tsx';
import { LevelChangeDialog } from './LevelChangeDialog.tsx';
import { useCeoName } from './useCeoName.ts';

const UNDO_MS = 30_000;
const VALUE_OPTIONS: Array<{ value: SwitchValue; label: string }> = [
  { value: 'ada', label: V.ada },
  { value: 'owner', label: V.owner },
];

/** Settings > Ada > How involved you are (GW2-07 8.2, board inv-03): the level, what comes to you and go-with. */
export function InvolvementTab() {
  const ceoName = useCeoName();
  const q = useCeoPolicy();
  const save = useSaveCeoPolicy();
  const toast = useToast();
  const [level, setLevel] = useState<InvolvementLevel | null>(null);
  const [kind, setKind] = useState<InvolvementKind | null>(null);
  const [goWithAsk, setGoWithAsk] = useState(false);

  if (q.isPending) return <PageSkeleton label="Loading" />;
  if (q.error instanceof ApiError && q.error.status === 404)
    return <Callout tone="info">{withCeoName(X.noCeo, ceoName)}</Callout>;
  if (!q.data) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;

  const saved = q.data.policy;
  const canEdit = q.data.canEdit;
  const inv = involvementOf(saved);
  const stored = saved.involvement !== undefined;
  const busy = save.isPending;

  /** Save `next` (built from the last saved policy) with Undo; `confirmDelegation` only when it gives Ada more freedom. */
  function commit(next: CeoPolicy, message: string) {
    const confirm = needsConfirm(saved, next);
    const back = clonePolicy(next);
    back.involvement = involvementOf(saved);
    back.delegated = [...saved.delegated];
    save.mutate(
      { policy: next, ...(confirm ? { confirmDelegation: true } : {}), note: 'involvement' },
      {
        onSuccess: () =>
          toast.success(
            message,
            {
              label: X.undo,
              // An Undo of a tightening gives freedom back, which the server only accepts when confirmed.
              onClick: () => save.mutate({ policy: back, confirmDelegation: true, note: 'involvement undo' }),
            },
            { durationMs: UNDO_MS },
          ),
      },
    );
  }

  const pickKind = (k: InvolvementKind, v: SwitchValue) => {
    if (v === effectiveSwitch(saved, k)) return;
    if (v === 'ada') setKind(k);
    else commit(setSwitch(saved, k, 'owner'), X.savedAskMe(INVOLVEMENT_KIND_WORDS[k].label));
  };
  const pickGoWith = (on: boolean) => {
    if (on === inv.goWithRecommendations) return;
    if (on) setGoWithAsk(true);
    else commit(setGoWith(saved, false), X.savedGoWithOff);
  };
  const pickLevel = (l: InvolvementLevel) => {
    if (l !== inv.level) setLevel(l);
  };

  const plan = level ? planLevelChange(saved, level) : null;
  const levelWords = INVOLVEMENT_LEVEL_WORDS[inv.level];

  return (
    <div className="space-y-4" data-testid="involvement-tab">
      {!canEdit && (
        <Callout tone="info" data-testid="involvement-readonly">
          {X.readOnly}
        </Callout>
      )}

      <Panel title={INVOLVEMENT_QUESTION}>
        {canEdit ? (
          <fieldset disabled={busy} data-testid="involvement-level">
            <legend className="sr-only">{INVOLVEMENT_QUESTION}</legend>
            <div role="radiogroup" aria-label={INVOLVEMENT_QUESTION} className="space-y-2">
              {INVOLVEMENT_LEVELS.map((l) => (
                <label key={l} className="flex cursor-pointer items-start gap-2.5">
                  <input
                    type="radio"
                    name="involvement-level"
                    className="mt-1"
                    checked={inv.level === l}
                    onChange={() => pickLevel(l)}
                  />
                  <span>
                    <span className="block font-semibold text-fg">{INVOLVEMENT_LEVEL_WORDS[l].title}</span>
                    <span className="block text-sm text-muted">{INVOLVEMENT_LEVEL_WORDS[l].line}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : (
          <div data-testid="involvement-level">
            <p className="font-semibold text-fg">{levelWords.title}</p>
            <p className="text-sm text-muted">{levelWords.line}</p>
          </div>
        )}
        {!stored && <p className="mt-2 text-sm text-muted">{INVOLVEMENT_EXISTING_ORG_LINE}</p>}
        <Disclosure summary="What this means" className="mt-3">
          <p className="text-sm text-muted">{levelWords.help}</p>
        </Disclosure>
      </Panel>

      <Panel title={INVOLVEMENT_KINDS_TITLE}>
        <p className="mb-2 text-sm text-muted">{INVOLVEMENT_KINDS_SUB}</p>
        <fieldset disabled={busy}>
          <legend className="sr-only">{INVOLVEMENT_KINDS_TITLE}</legend>
          <ul className="divide-y divide-line">
            {INVOLVEMENT_KINDS.map((k) => {
              const w = INVOLVEMENT_KIND_WORDS[k];
              const value = effectiveSwitch(saved, k);
              return (
                <li
                  key={k}
                  data-testid={`involvement-kind-${k}`}
                  className="flex flex-wrap items-center justify-between gap-3 py-2.5"
                >
                  <div className="min-w-0 flex-1 basis-64">
                    <p className="flex flex-wrap items-center gap-2 font-medium text-fg">
                      {w.label}
                      {k !== 'release_production' && changedByYou(inv, k) && (
                        <Badge tone="brand">{INVOLVEMENT_CHANGED_BY_YOU}</Badge>
                      )}
                    </p>
                    <p className="text-sm text-muted">{w.line}</p>
                  </div>
                  {k === 'release_production' ? (
                    <div className="flex items-center gap-2">
                      <Badge tone={value === 'ada' ? 'success' : 'neutral'}>{V[value]}</Badge>
                      {canEdit && (
                        <ButtonLink to="/org/ceo?tab=authority" size="sm">
                          {value === 'ada' ? X.changeHandOver : X.handToAda}
                        </ButtonLink>
                      )}
                    </div>
                  ) : canEdit ? (
                    <Segmented
                      label={w.label}
                      value={value}
                      onChange={(v) => pickKind(k, v)}
                      options={VALUE_OPTIONS}
                    />
                  ) : (
                    <Badge tone={value === 'ada' ? 'success' : 'neutral'}>{V[value]}</Badge>
                  )}
                </li>
              );
            })}
          </ul>
        </fieldset>
      </Panel>

      <Panel title={GW.title} data-testid="involvement-go-with">
        <p className="mb-2 text-sm text-muted">{GW.line}</p>
        {canEdit ? (
          <fieldset disabled={busy}>
            <legend className="sr-only">{GW.title}</legend>
            <Segmented
              label={GW.title}
              value={inv.goWithRecommendations ? 'on' : 'off'}
              onChange={(v) => pickGoWith(v === 'on')}
              options={[
                { value: 'on', label: 'On' },
                { value: 'off', label: 'Off' },
              ]}
            />
          </fieldset>
        ) : (
          <Badge tone={inv.goWithRecommendations ? 'success' : 'neutral'}>
            {inv.goWithRecommendations ? 'On' : 'Off'}
          </Badge>
        )}
      </Panel>

      <Panel title={INVOLVEMENT_ALWAYS_YOURS_TITLE} data-testid="involvement-always-yours">
        <p className="mb-2 text-sm text-muted">{INVOLVEMENT_ALWAYS_YOURS_SUB}</p>
        <ul className="divide-y divide-line">
          {INVOLVEMENT_ALWAYS_YOURS.map((text) => (
            <li key={text} className="flex items-center gap-2.5 py-2 text-sm">
              <Lock aria-hidden="true" className="size-4 shrink-0 text-muted" />
              <span className="min-w-0 flex-1 text-fg">{text}</span>
              <Badge>{INVOLVEMENT_ALWAYS_YOURS_ROW}</Badge>
            </li>
          ))}
        </ul>
      </Panel>

      {inv.level !== 'hands_on' && <p className="text-sm text-muted">{INVOLVEMENT_TEAM_NOTE}</p>}
      <div>
        <ButtonLink to="/org/ceo?tab=activity" variant="link">
          {X.seeWhatAdaDid}
        </ButtonLink>
      </div>

      {save.error && <ErrorBox error={save.error} />}

      {plan && level && (
        <LevelChangeDialog
          key={level}
          plan={plan}
          pending={busy}
          onCancel={() => setLevel(null)}
          onConfirm={(keep) => {
            commit(plan.apply(keep).policy, X.savedLevel(INVOLVEMENT_LEVEL_WORDS[level].title));
            setLevel(null);
          }}
        />
      )}
      {kind && (
        <ConfirmDialog
          open
          onOpenChange={(o) => {
            if (!o) setKind(null);
          }}
          title={X.switchConfirmTitle}
          confirmLabel={X.switchConfirm}
          cancelLabel={X.back}
          tone="primary"
          onConfirm={() => {
            commit(setSwitch(saved, kind, 'ada'), X.savedAdaDecides(INVOLVEMENT_KIND_WORDS[kind].label));
            setKind(null);
          }}
        >
          <p className="text-sm">
            {INVOLVEMENT_KIND_WORDS[kind].label}: {INVOLVEMENT_KIND_WORDS[kind].line}
          </p>
          <p className="mt-2 text-sm text-muted">{X.switchConfirmLine}</p>
        </ConfirmDialog>
      )}
      {goWithAsk && (
        <ConfirmDialog
          open
          onOpenChange={(o) => {
            if (!o) setGoWithAsk(false);
          }}
          title={GW.confirmTitle}
          confirmLabel={GW.confirmLabel}
          cancelLabel={X.back}
          tone="primary"
          onConfirm={() => {
            commit(setGoWith(saved, true), X.savedGoWithOn);
            setGoWithAsk(false);
          }}
        >
          <p className="text-sm">{GW.line}</p>
          <p className="mt-2 text-sm text-muted">{GW.confirmExtra}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
