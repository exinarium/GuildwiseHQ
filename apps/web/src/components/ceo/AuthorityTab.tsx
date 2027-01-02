import {
  ACTION_CLASSES,
  CEO_LIMIT_FIELDS,
  type CeoLimitKey,
  type CeoMode,
  type CeoPolicy,
  type CeoStatusDto,
  ceoLimitRange,
  clonePolicy,
  type GovernedRow,
  INVOLVEMENT_EXTRA,
  involvementGovernedRows,
  isHardNever,
  OWNER_RESERVED_KEYS,
  OWNER_RESERVED_LABEL,
  type OwnerReservedKey,
  withCeoName,
  withDelegation,
} from '@aom/shared';
import { useEffect, useState } from 'react';
import { useCeoPolicy, useResetCeoPolicy, useSaveCeoPolicy } from '../../api/queries/ceo.ts';
import { classLabel } from '../../lib/ceo.ts';
import { deskKindLabel } from '../../lib/desk.ts';
import { cx } from '../ui/cx.ts';
import {
  Badge,
  Button,
  ButtonLink,
  Callout,
  ConfirmDialog,
  ErrorBox,
  Panel,
  Spinner,
  TextInput,
} from '../ui.tsx';
import { useCeoName } from './useCeoName.ts';

const MODES: Array<{ value: CeoMode; label: string }> = [
  { value: 'decide', label: 'Decide' },
  { value: 'recommend', label: 'Recommend' },
  { value: 'never', label: 'Never' },
];

const CLASS_NOTE: Partial<Record<string, string>> = {
  'agent.retire': 'Firing: Ada benches first, then asks you to confirm.',
  'card.cancel': 'Cancelling more than 3 cards at once is always yours.',
  'devops.approve': 'Destructive DevOps actions are listed below as owner-reserved.',
  'memory.write': 'Only things you said or decided.',
  'document.file': 'Documents Ada files wait for approval in Documents.',
  'document.approve':
    'Recommend: Ada adds her view to each document waiting in Documents, and you approve. Decide: she approves or rejects them herself; each approval is in her daily report with Undo. Documents you upload are never touched.',
};

type LimitField = { label: string; min: number; max: number; step?: number; hint?: string };
const LIMIT_KEYS = Object.keys(CEO_LIMIT_FIELDS) as CeoLimitKey[];
const limitField = (k: CeoLimitKey): LimitField => CEO_LIMIT_FIELDS[k];
const limitInvalid = (k: CeoLimitKey, v: number): boolean => {
  const f = limitField(k);
  return !Number.isFinite(v) || v < f.min || v > f.max || (!f.step && !Number.isInteger(v));
};

const deskLabel = (key: string): string => {
  const [kind = '', sub = '*'] = key.split(':');
  return sub === '*' ? `Any ${kind}` : `${kind}: ${deskKindLabel({ kind: kind as 'alert', subkind: sub })}`;
};

function ModeRadios({
  name,
  label,
  value,
  onChange,
  disabled,
}: {
  name: string;
  label: string;
  value: CeoMode;
  onChange: (m: CeoMode) => void;
  disabled: boolean;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-x-4 gap-y-1">
      {MODES.map((m) => (
        <label
          key={m.value}
          className={cx(
            'inline-flex items-center gap-1.5 text-sm',
            disabled ? 'text-disabled-fg' : 'text-fg',
          )}
        >
          <input
            type="radio"
            name={name}
            value={m.value}
            checked={value === m.value}
            disabled={disabled}
            onChange={() => onChange(m.value)}
            className="size-4"
            aria-label={`${label}: ${m.label}`}
          />
          <span aria-hidden="true">{m.label}</span>
        </label>
      ))}
    </div>
  );
}

/** The chip and link that replace the controls of a row the owner's involvement level sets. */
function GovernedMark({ label }: { label: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Badge tone="info" data-testid="ceo-governed">
        {INVOLVEMENT_EXTRA.governed}
      </Badge>
      <ButtonLink to="/settings/ada" size="sm" aria-label={`${INVOLVEMENT_EXTRA.governedLink}: ${label}`}>
        {INVOLVEMENT_EXTRA.governedLink}
      </ButtonLink>
    </span>
  );
}

/** The Authority tab: what the CEO may decide, recommend or never do (the server decides, the prompt does not). */
export function AuthorityTab({ status }: { status: CeoStatusDto }) {
  const ceoName = useCeoName();
  const q = useCeoPolicy();
  const save = useSaveCeoPolicy();
  const reset = useResetCeoPolicy();
  const [draft, setDraft] = useState<CeoPolicy | null>(null);
  const [delegating, setDelegating] = useState<OwnerReservedKey | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const version = q.data?.policy.version;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new saved version replaces the draft
  useEffect(() => {
    if (q.data) setDraft(clonePolicy(q.data.policy));
  }, [version]);

  if (q.isPending) return <Spinner label="Loading the policy" />;
  if (!q.data || !draft) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  const canEdit = q.data.canEdit;
  const dirty = JSON.stringify(draft) !== JSON.stringify(q.data.policy);
  const saved = q.data.policy;
  /** Delegations the reset gives back to the CEO (from the saved policy, not the draft). */
  const restored = q.data.defaults.delegated.filter((k) => !saved.delegated.includes(k));
  const setClass = (c: string, mode: CeoMode) =>
    setDraft((d) => {
      if (!d) return d;
      const n = clonePolicy(d);
      n.classes[c] = { mode };
      return n;
    });
  const setDesk = (k: string, mode: CeoMode) =>
    setDraft((d) => (d ? { ...d, desk: { ...d.desk, [k]: mode } } : d));
  const setLimit = (k: CeoLimitKey, v: number) =>
    setDraft((d) => (d ? { ...d, limits: { ...d.limits, [k]: v } } : d));
  const invalid = LIMIT_KEYS.some((k) => limitInvalid(k, draft.limits[k]));
  const rows = ACTION_CLASSES.filter((c) => !isHardNever(c));
  // The rows the level sets, from the SAVED policy (the server's view), so a level change shows at once.
  const governedRows = involvementGovernedRows(saved);
  const governedAt = (kind: GovernedRow['kind'], key: string): GovernedRow | undefined =>
    governedRows.find((r) => r.kind === kind && r.key === key);
  // The draft keeps the stored values and leaves the level to Settings > Ada, so a save never reverts it.
  const policyToSave = (p: CeoPolicy): CeoPolicy => {
    const { involvement: _level, ...rest } = p;
    return rest;
  };
  const deskKeys = [
    ...new Set([
      ...Object.keys(draft.desk),
      ...governedRows.filter((r) => r.kind === 'desk').map((r) => r.key),
    ]),
  ].sort();

  return (
    <div className="flex flex-col gap-4" data-testid="ceo-authority">
      <Callout
        tone="info"
        role="note"
        data-testid="ceo-authority-involvement"
        actions={
          <ButtonLink to="/settings/ada" size="sm">
            {withCeoName(INVOLVEMENT_EXTRA.authorityLink, ceoName)}
          </ButtonLink>
        }
      >
        {withCeoName(INVOLVEMENT_EXTRA.authorityPointer, ceoName)}
      </Callout>
      {!canEdit && (
        <Callout tone="info" role="note" data-testid="ceo-authority-readonly">
          Only the Owner can change {ceoName}'s authority. You can read it here.
        </Callout>
      )}

      <Panel title={`What ${ceoName} may do`} padding="none">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Authority by kind of action</caption>
            <thead>
              <tr className="border-b border-line text-xs text-muted">
                <th scope="col" className="px-4 py-2 font-medium">
                  Action
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Mode
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Note
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((c) => {
                const g = governedAt('class', c);
                const gMode = g?.kind === 'class' ? g.mode : null;
                return (
                  <tr key={c} data-testid={`ceo-class-${c}`} data-governed={gMode ? 'true' : undefined}>
                    <th scope="row" className="px-4 py-2 font-medium text-fg">
                      {classLabel(c)}
                    </th>
                    <td className="px-4 py-2">
                      <ModeRadios
                        name={`class-${c}`}
                        label={classLabel(c)}
                        value={gMode ?? draft.classes[c]?.mode ?? 'recommend'}
                        onChange={(m) => setClass(c, m)}
                        disabled={!canEdit || gMode !== null}
                      />
                    </td>
                    <td className="px-4 py-2 text-xs text-muted">
                      {CLASS_NOTE[c] && <span className="block">{withCeoName(CLASS_NOTE[c], ceoName)}</span>}
                      {gMode && <GovernedMark label={classLabel(c)} />}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title="Owner-reserved matters">
        <p className="mb-3 text-sm text-muted">
          These always come to you as a recommendation, unless you delegate one. Delegating names the risk and
          asks you to confirm.
        </p>
        <ul className="divide-y divide-line" data-testid="ceo-reserved">
          {OWNER_RESERVED_KEYS.map((k) => {
            const g = governedAt('reserved', k);
            const on = g?.kind === 'reserved' ? g.on : draft.delegated.includes(k);
            return (
              <li key={k} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="text-sm text-fg">
                  {OWNER_RESERVED_LABEL[k]}{' '}
                  <Badge tone={on ? 'amber' : 'neutral'}>
                    {on ? `Delegated to ${ceoName}` : 'You decide'}
                  </Badge>
                </span>
                {g && <GovernedMark label={OWNER_RESERVED_LABEL[k]} />}
                {canEdit &&
                  !g &&
                  (on ? (
                    <Button
                      size="sm"
                      onClick={() => setDraft((d) => (d ? withDelegation(d, k, false) : d))}
                      aria-label={`Take back: ${OWNER_RESERVED_LABEL[k]}`}
                    >
                      Take back
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      onClick={() => setDelegating(k)}
                      disabled={invalid}
                      aria-label={`Delegate: ${OWNER_RESERVED_LABEL[k]}`}
                    >
                      Delegate...
                    </Button>
                  ))}
              </li>
            );
          })}
        </ul>
      </Panel>

      <Panel title="Items on the desk">
        <p className="mb-3 text-sm text-muted">
          How {ceoName} treats each kind of desk item. The most specific line wins.
        </p>
        <ul className="divide-y divide-line" data-testid="ceo-desk-map">
          {deskKeys.map((k) => {
            const g = governedAt('desk', k);
            const gMode = g?.kind === 'desk' ? g.mode : null;
            return (
              <li
                key={k}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
                data-governed={gMode ? 'true' : undefined}
              >
                <span className="text-sm text-fg">{deskLabel(k)}</span>
                <ModeRadios
                  name={`desk-${k}`}
                  label={`Desk ${deskLabel(k)}`}
                  value={gMode ?? draft.desk[k] ?? 'recommend'}
                  onChange={(m) => setDesk(k, m)}
                  disabled={!canEdit || gMode !== null}
                />
                {gMode && <GovernedMark label={deskLabel(k)} />}
              </li>
            );
          })}
        </ul>
      </Panel>

      <Panel title="Confidence and limits">
        <div className="flex flex-col gap-4">
          <label className="flex flex-col gap-1.5 text-sm font-medium text-fg">
            Minimum confidence to decide: {Math.round(draft.minConfidence * 100)}%
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={draft.minConfidence}
              disabled={!canEdit}
              onChange={(e) => setDraft({ ...draft, minConfidence: Number(e.target.value) })}
              data-testid="ceo-min-confidence"
              className="w-full max-w-md"
            />
            <span className="text-xs font-normal text-subtle">
              Below this {ceoName} recommends instead of deciding.
            </span>
          </label>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {LIMIT_KEYS.map((k) => {
              const f = limitField(k);
              const v = draft.limits[k];
              return (
                <TextInput
                  key={k}
                  label={withCeoName(f.label, ceoName)}
                  type="number"
                  inputMode="decimal"
                  min={f.min}
                  max={f.max}
                  step={f.step ?? 1}
                  disabled={!canEdit}
                  value={Number.isNaN(v) ? '' : String(v)}
                  hint={f.hint}
                  error={limitInvalid(k, v) ? ceoLimitRange(k) : undefined}
                  onChange={(e) => setLimit(k, e.target.value === '' ? Number.NaN : Number(e.target.value))}
                />
              );
            })}
          </div>
        </div>
      </Panel>

      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            loading={save.isPending}
            disabled={!dirty || invalid}
            onClick={() => save.mutate({ policy: policyToSave(draft) })}
            data-testid="ceo-policy-save"
          >
            Save
          </Button>
          <Button onClick={() => setConfirmReset(true)}>Reset to defaults</Button>
          <span className="text-sm text-muted" data-testid="ceo-policy-version">
            Policy version {q.data.policy.version}
          </span>
        </div>
      )}
      {!canEdit && (
        <p className="text-sm text-muted" data-testid="ceo-policy-version">
          Policy version {q.data.policy.version}
        </p>
      )}
      <ErrorBox error={save.error ?? reset.error} />

      <ConfirmDialog
        open={delegating !== null}
        onOpenChange={(o) => !o && setDelegating(null)}
        title={`Delegate this to ${ceoName}?`}
        confirmLabel="Delegate"
        pending={save.isPending}
        onConfirm={() => {
          if (!delegating || invalid) return;
          save.mutate(
            { policy: policyToSave(withDelegation(draft, delegating, true)), confirmDelegation: true },
            { onSuccess: () => setDelegating(null) },
          );
        }}
      >
        {delegating && (
          <div className="flex flex-col gap-2 text-sm text-muted" data-testid="ceo-delegate-dialog">
            <p className="font-medium text-fg">{OWNER_RESERVED_LABEL[delegating]}</p>
            <p>
              {ceoName} will decide this without asking you, within the limits and minimum confidence. A wrong
              decision here can cost money, reach people outside the organization, or be impossible to undo.
              You can take it back at any time, but not what was already done.
            </p>
          </div>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title="Reset the policy to the defaults?"
        description={`Every mode, limit and delegation goes back to the defaults. This becomes a new policy version.${
          governedRows.length > 0 ? ` ${INVOLVEMENT_EXTRA.resetKeepsGoverned}` : ''
        }`}
        confirmLabel="Reset"
        pending={reset.isPending}
        onConfirm={() =>
          reset.mutate(undefined, {
            onSuccess: () => {
              save.reset();
              setConfirmReset(false);
            },
          })
        }
      >
        {restored.length > 0 && (
          <div className="flex flex-col gap-2 text-sm text-muted" data-testid="ceo-reset-delegations">
            <p>This also delegates to {ceoName}:</p>
            <ul className="list-disc pl-5">
              {restored.map((k) => (
                <li key={k} className="font-medium text-fg">
                  {OWNER_RESERVED_LABEL[k]}
                </li>
              ))}
            </ul>
            <p>
              {ceoName} will decide this without asking you. You can take it back at any time, but not what
              was already done.
            </p>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
