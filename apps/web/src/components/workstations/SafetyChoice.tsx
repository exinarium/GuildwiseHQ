import {
  presetName,
  SAFETY_CHOICE_WORDS,
  SAFETY_SETTINGS,
  SAFETY_STATE_WORDS,
  type SafetyPreset,
  type SafetySettingsSet,
  type SafetyState,
  safetySettingsValue,
} from '@aom/shared';
import { useState } from 'react';
import { errorMessage } from '../../api/client.ts';
import { useRequestSafetyChange, useWorkstationSafety } from '../../api/queries/safety.ts';
import { Button, Callout, Dialog, ListSkeleton } from '../ui.tsx';
import { runnerCommandHelp, runnerCommandString, useWorkstationCli } from './RunnerCommand.tsx';

const W = SAFETY_CHOICE_WORDS;
const S = SAFETY_STATE_WORDS;

type Switches = SafetyState['switches'];
type Edits = Omit<SafetySettingsSet, 'helpers' | 'installScripts'> & {
  helpers?: Record<string, boolean>;
  installScripts?: Record<string, boolean>;
};

const SWITCH_ROWS: Record<
  string,
  { key: keyof Switches; options: Array<{ value: Switches[keyof Switches]; label: string }> }[]
> = {
  devopsRequests: [
    {
      key: 'devopsRequests',
      options: [
        { value: 'ask', label: 'Ask me first' },
        { value: 'auto', label: 'Start without asking' },
      ],
    },
  ],
  deploy: [
    {
      key: 'deploy',
      options: [
        { value: 'ask', label: 'Ask me first' },
        { value: 'off', label: 'Never from this computer' },
      ],
    },
  ],
  devopsInstall: [{ key: 'devopsInstall', options: yesNo() }],
  toolInstall: [{ key: 'toolInstall', options: yesNo() }],
  hygiene: [
    {
      key: 'hygiene',
      options: [
        { value: 'run', label: 'Yes' },
        { value: 'ask', label: 'No' },
      ],
    },
  ],
  ceiling: [
    { key: 'ceilingDocker', options: yesNo('Docker') },
    { key: 'containerEgress', options: yesNo('Internet for test containers') },
  ],
};

function yesNo(prefix?: string) {
  return [
    { value: true, label: prefix ? `${prefix}: Yes` : 'Yes' },
    { value: false, label: prefix ? `${prefix}: No` : 'No' },
  ];
}

/** The change the edits make, or null when nothing differs from what the computer has now. */
export function changeOf(state: SafetyState, picked: SafetyPreset | null, edits: Edits) {
  if (picked && picked !== state.preset) return { kind: 'preset' as const, preset: picked };
  const set: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(edits)) {
    if (k === 'helpers' || k === 'installScripts') {
      const row = state.settings.find((r) => r.id === k);
      const diff = Object.fromEntries(
        Object.entries(v as Record<string, boolean>).filter(
          ([key, on]) => row?.items?.find((i) => i.key === key)?.on !== on,
        ),
      );
      if (Object.keys(diff).length) set[k] = diff;
    } else if (state.switches[k as keyof Switches] !== v) set[k] = v;
  }
  return Object.keys(set).length ? { kind: 'settings' as const, set: set as SafetySettingsSet } : null;
}

/**
 * Settings, Computers: the safety settings of one computer, as it last reported them. Choosing a preset or editing a
 * setting only asks: the computer applies it after its approval passkey is touched there. Nothing is preselected and
 * nothing is remembered: a reload starts from what the computer reports.
 */
export function SafetyChoice({
  workstationId,
  name,
  online,
  summary = true,
}: {
  workstationId: string;
  name: string;
  online: boolean;
  /** false: only the "Safety settings" button and its sheet (Settings > Computers shows the preset in its own row). */
  summary?: boolean;
}) {
  const q = useWorkstationSafety(workstationId);
  const req = useRequestSafetyChange(workstationId);
  // that computer's own setup command (short, full, or the placeholder with the help line when it reported none)
  const ws = useWorkstationCli(workstationId);
  const setupCommand = runnerCommandString(ws, 'setup');
  const setupHelp = runnerCommandHelp(ws).trim();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<SafetyPreset | null>(null);
  const [edits, setEdits] = useState<Edits>({});
  const state = q.data?.state ?? null;
  const last = q.data?.request ?? null;
  const waiting = req.isPending || last?.status === 'sent';
  const reset = () => {
    setPicked(null);
    setEdits({});
    req.reset();
  };

  if (q.isPending)
    return summary ? (
      <ListSkeleton rows={1} />
    ) : (
      <Button variant="secondary" size="sm" disabled>
        {W.settingsButton}
      </Button>
    );
  if (q.isError) return <Callout tone="danger">{errorMessage(q.error)}</Callout>;

  const change = state ? changeOf(state, picked, edits) : null;
  const send = () => {
    if (change) req.mutate(change, { onSuccess: () => setEdits({}) });
  };
  const button = (
    <Button variant="secondary" size={summary ? 'md' : 'sm'} disabled={!state} onClick={() => setOpen(true)}>
      {W.settingsButton}
    </Button>
  );

  return (
    <section data-testid="safety-settings" className={summary ? 'space-y-2' : 'contents'}>
      {summary ? (
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-medium">{W.settingsRow}</p>
            <p className="text-sm text-muted" data-testid="safety-summary">
              {state ? safetySettingsValue(state.preset) : S.empty(name)}
            </p>
          </div>
          {button}
        </div>
      ) : (
        button
      )}
      <Dialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) reset();
        }}
        title={W.settingsButton}
        description={name}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              {W.close}
            </Button>
            {state?.canChange === 'passkey' && (
              <Button disabled={!change || !online || waiting} loading={req.isPending} onClick={send}>
                {S.ask(name)}
              </Button>
            )}
          </>
        }
      >
        {state && (
          <SafetySheet
            state={state}
            name={name}
            online={online}
            setupCommand={setupCommand}
            setupHelp={setupHelp}
            picked={picked}
            setPicked={setPicked}
            edits={edits}
            setEdits={setEdits}
            locked={waiting || state.canChange === 'terminal' || !online}
          />
        )}
        <div className="mt-3 space-y-2">
          {!online && <Callout tone="warning">{S.offline(name)}</Callout>}
          {state?.canChange === 'terminal' && (
            <Callout tone="info">
              <span className="block" data-testid="safety-terminal-only">
                {S.terminalOnly(name, setupCommand)}
              </span>
              {setupHelp && (
                <span className="block text-muted" data-testid="safety-terminal-help">
                  {setupHelp}
                </span>
              )}
            </Callout>
          )}
          {waiting && (
            <p role="status" data-testid="safety-waiting">
              {S.waiting(name)}
            </p>
          )}
          {!waiting && last?.status === 'applied' && <p role="status">{S.applied(name)}</p>}
          {!waiting && last && last.status !== 'applied' && last.status !== 'sent' && (
            <Callout tone="danger" title={S.failedTitle} data-testid="safety-failed">
              {last.reason ?? S.reasons[last.status]}
            </Callout>
          )}
          {req.isError && (
            <Callout tone="danger" title={S.failedTitle} data-testid="safety-failed">
              {errorMessage(req.error)}
            </Callout>
          )}
        </div>
      </Dialog>
    </section>
  );
}

function SafetySheet({
  state,
  setupCommand,
  setupHelp,
  picked,
  setPicked,
  edits,
  setEdits,
  locked,
}: {
  state: SafetyState;
  name: string;
  online: boolean;
  /** That computer's setup command, for the settings only the terminal changes. */
  setupCommand: string;
  /** The help line when that command is not known, else ''. */
  setupHelp: string;
  picked: SafetyPreset | null;
  setPicked: (p: SafetyPreset) => void;
  edits: Edits;
  setEdits: (e: Edits) => void;
  locked: boolean;
}) {
  const preset = (p: SafetyPreset, text: string, chip?: string) => (
    <button
      type="button"
      aria-pressed={picked === p}
      disabled={locked}
      onClick={() => setPicked(p)}
      className="rounded-card border border-line p-3 text-left aria-pressed:border-accent disabled:opacity-60"
    >
      <span className="block font-medium">
        {presetName(p)}
        {chip ? <span className="ml-2 text-xs text-muted">{chip}</span> : null}
        {state.preset === p ? <span className="ml-2 text-xs text-muted">{S.current}</span> : null}
      </span>
      <span className="block text-sm text-muted">{text}</span>
    </button>
  );
  const switchValue = <K extends keyof Switches>(k: K): Switches[K] =>
    (edits[k as keyof Edits] as Switches[K] | undefined) ?? state.switches[k];
  const itemOn = (row: 'helpers' | 'installScripts', key: string, on: boolean) => edits[row]?.[key] ?? on;
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        {preset('balanced', W.balanced.text, W.balanced.chip)}
        {preset('strict', W.strict.text)}
      </div>
      <table className="w-full text-left text-sm" data-testid="safety-settings-table">
        <tbody>
          {SAFETY_SETTINGS.map((s) => {
            const row = state.settings.find((r) => r.id === s.id);
            const controls = SWITCH_ROWS[s.id];
            return (
              <tr key={s.id} className="align-top">
                <th scope="row" className="py-1 pr-2 font-normal">
                  {s.label}
                </th>
                <td className="py-1">
                  {!s.editable || s.id === 'profile' ? (
                    <span>
                      {/* the profile is always named by the preset: an older computer still reports "Standard" */}
                      {s.id === 'profile' ? presetName(state.preset) : (row?.value ?? '')}
                      {!s.editable && (
                        <span className="block text-xs text-muted">{S.readOnly(setupCommand)}</span>
                      )}
                    </span>
                  ) : controls ? (
                    controls.map((c) => (
                      <select
                        key={c.key}
                        aria-label={`${s.label}${controls.length > 1 ? ` (${c.key})` : ''}`}
                        disabled={locked}
                        value={String(switchValue(c.key))}
                        onChange={(e) => {
                          const o = c.options.find((x) => String(x.value) === e.target.value);
                          if (o) setEdits({ ...edits, [c.key]: o.value });
                        }}
                        className="mr-2 rounded-control border border-line bg-surface px-2 py-1"
                      >
                        {c.options.map((o) => (
                          <option key={String(o.value)} value={String(o.value)}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    ))
                  ) : row?.items?.length ? (
                    row.items.map((i) => (
                      <label key={i.key} className="mr-3 inline-flex items-center gap-1">
                        <input
                          type="checkbox"
                          disabled={locked}
                          checked={itemOn(s.id as 'helpers' | 'installScripts', i.key, i.on)}
                          onChange={(e) => {
                            const id = s.id as 'helpers' | 'installScripts';
                            setEdits({ ...edits, [id]: { ...edits[id], [i.key]: e.target.checked } });
                          }}
                        />
                        {i.name}
                      </label>
                    ))
                  ) : (
                    <span>{row?.value ?? ''}</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {setupHelp && SAFETY_SETTINGS.some((s) => !s.editable) && (
        <p className="text-xs text-muted" data-testid="safety-readonly-help">
          {setupHelp}
        </p>
      )}
    </div>
  );
}
