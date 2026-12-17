import { SAFETY_CHOICE_WORDS, SAFETY_SETTING_ROWS, SAFETY_STATE_WORDS, type SafetyPreset } from '@aom/shared';
import { useState } from 'react';
import { errorMessage } from '../../api/client.ts';
import { useRequestSafetyChange } from '../../api/queries/safety.ts';
import { Button, Callout, Dialog } from '../ui.tsx';

const W = SAFETY_CHOICE_WORDS;

/** The twelve settings with the Balanced and Strict columns. Reading it changes nothing. */
export function SafetySettingsTable() {
  return (
    <table className="w-full text-left text-sm" data-testid="safety-settings-table">
      <thead>
        <tr>
          <th scope="col">Setting</th>
          <th scope="col">{W.balanced.name}</th>
          <th scope="col">{W.strict.name}</th>
        </tr>
      </thead>
      <tbody>
        {SAFETY_SETTING_ROWS.map((r) => (
          <tr key={r.n}>
            <th scope="row" className="font-normal">
              {r.label}
            </th>
            <td>{r.balanced ?? 'Not changed'}</td>
            <td>{r.strict ?? 'Not changed'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Settings, Computers: the one safety choice of a computer. Neither preset is selected when it opens and nothing is
 * remembered. Continue only proposes the change; the computer holds it until its approval passkey is touched.
 */
export function SafetyChoice({ workstationId, online }: { workstationId: string; online: boolean }) {
  const [picked, setPicked] = useState<SafetyPreset | null>(null);
  const [modal, setModal] = useState(false);
  const req = useRequestSafetyChange(workstationId);
  const send = () => {
    if (picked) req.mutate({ kind: 'preset', preset: picked });
  };
  const choice = (preset: SafetyPreset, name: string, text: string, chip?: string) => (
    <button
      type="button"
      aria-pressed={picked === preset}
      onClick={() => setPicked(preset)}
      className="rounded-card border border-line p-3 text-left aria-pressed:border-accent"
    >
      <span className="block font-medium">
        {name}
        {chip ? <span className="ml-2 text-xs text-muted">{chip}</span> : null}
      </span>
      <span className="block text-sm text-muted">{text}</span>
    </button>
  );
  return (
    <section aria-label={W.title} data-testid="safety-choice" className="space-y-3">
      <h3 className="font-medium">{W.title}</h3>
      <p className="text-sm text-muted">{W.line}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {choice('balanced', W.balanced.name, W.balanced.text, W.balanced.chip)}
        {choice('strict', W.strict.name, W.strict.text)}
      </div>
      {!picked && !req.isSuccess && <p className="text-sm text-muted">{SAFETY_STATE_WORDS.empty}</p>}
      {!online && <Callout tone="warning">{SAFETY_STATE_WORDS.offline}</Callout>}
      {req.isPending && <p role="status">{SAFETY_STATE_WORDS.waiting}</p>}
      {req.isSuccess && <p role="status">{SAFETY_STATE_WORDS.sent}</p>}
      {req.isError && (
        <Callout tone="danger">
          {SAFETY_STATE_WORDS.failed} ({errorMessage(req.error)})
        </Callout>
      )}
      <div className="flex gap-2">
        <Button disabled={!picked || !online || req.isPending} onClick={send}>
          {W.continue}
        </Button>
        <Button variant="secondary" onClick={() => setModal(true)}>
          {W.seeSettings}
        </Button>
      </div>
      <Dialog
        open={modal}
        onOpenChange={setModal}
        title={W.modalTitle}
        description={W.modalNote}
        footer={<Button onClick={() => setModal(false)}>{W.close}</Button>}
      >
        <SafetySettingsTable />
      </Dialog>
    </section>
  );
}
