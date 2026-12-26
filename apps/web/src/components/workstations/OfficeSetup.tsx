import {
  directModelId,
  type InstallerStatus,
  OFFICE_HELP_HREF,
  OFFICE_REASON_TEXT,
  OFFICE_TEXT,
  type OfficeReason,
} from '@aom/shared';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useHire } from '../../api/queries/agents.ts';
import { useWorkstationProviders } from '../../api/queries/providers.ts';
import { Button, Callout } from '../ui.tsx';

/**
 * Office work only, as the install progress shows it. The PC itself asks (the choice is made there); this page follows
 * along: the drawn choices when the Linux feature cannot run (fr-10 / fr-09), then the office set-up and its key.
 */
export type OfficeView =
  | { kind: 'none' }
  | { kind: 'choices'; reason: OfficeReason }
  | { kind: 'setting-up' }
  | { kind: 'key' }
  | { kind: 'failed'; message: string }
  | { kind: 'connected' };

/** Where an install stands for office work only, from the steps the script reported (newest last). */
export function officeView(status: InstallerStatus | undefined): OfficeView {
  const steps = status?.steps ?? [];
  const office = steps.filter((s) => s.step === 'office' || s.step === 'office-key');
  const last = office.at(-1);
  if (last) {
    if (last.status === 'fail')
      return { kind: 'failed', message: last.detail || OFFICE_TEXT.states.notConnected };
    if (status?.state === 'done' && status.result === 'success') return { kind: 'connected' };
    if (status?.result === 'failed') return { kind: 'failed', message: OFFICE_TEXT.states.notConnected };
    if (last.step === 'office-key') return { kind: 'key' };
    return { kind: 'setting-up' };
  }
  const ask = steps.filter((s) => s.step === 'linux-feature' && s.status === 'needs_you' && s.reason).at(-1);
  // a later step means the PC went on the normal way (check again, or an administrator)
  if (ask?.reason && steps.at(-1) === ask) return { kind: 'choices', reason: ask.reason };
  return { kind: 'none' };
}

/** The drawn choices, shown here as a list: the person at the PC picks one there. Office work only is last, never picked. */
export function OfficeChoices({ reason }: { reason: OfficeReason }) {
  const admin = reason === 'no_admin';
  const t = admin ? OFFICE_TEXT.noAdmin : OFFICE_TEXT.virtualization;
  const options: [string, string | null][] = admin
    ? [
        [OFFICE_TEXT.noAdmin.askIt, OFFICE_TEXT.noAdmin.askItDetail],
        [OFFICE_TEXT.noAdmin.otherComputer, OFFICE_TEXT.noAdmin.otherComputerDetail],
        [OFFICE_TEXT.office.title, OFFICE_TEXT.office.detail],
        [OFFICE_TEXT.noAdmin.retry, null],
      ]
    : [
        [OFFICE_TEXT.virtualization.showMeHow, null],
        [OFFICE_TEXT.virtualization.server, OFFICE_TEXT.virtualization.serverDetail],
        [OFFICE_TEXT.office.title, OFFICE_TEXT.office.detail],
        [OFFICE_TEXT.virtualization.retry, null],
      ];
  return (
    <Callout tone="warning" role="status" data-testid="office-choices" data-reason={reason} title={t.title}>
      <p>{reason === 'linux_feature_failed' ? OFFICE_REASON_TEXT.linux_feature_failed : t.body}</p>
      <ol className="mt-2 flex list-decimal flex-col gap-1 pl-5" aria-label="Choices on your PC">
        {options.map(([label, detail]) => (
          <li key={label} data-testid="office-choice" data-selected="false">
            <span className="font-medium">{label}</span>
            {detail && <span className="block text-xs text-muted">{detail}</span>}
          </li>
        ))}
      </ol>
      <p className="mt-2 text-xs text-muted">Choose on the PC, in the installer window.</p>
      <Link className="mt-1 inline-block text-sm underline" to={OFFICE_HELP_HREF[reason]}>
        {OFFICE_TEXT.setUpLinux}
      </Link>
    </Callout>
  );
}

/** "Meet your office agent": hires a Personal Assistant on the model-only runtime, only once the key is there. */
function MeetAgent({ workstationId }: { workstationId: string }) {
  const providers = useWorkstationProviders(workstationId);
  const hire = useHire();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  // The model-only runtime names a model `<provider>:<model>`; the runner reports bare model ids per provider.
  const provider = providers.data?.providers.find((p) => !p.problem && p.models.length > 0);
  const first = provider?.models[0];
  const model = provider && first ? directModelId(provider.id, first.id) : undefined;
  const ready = !!providers.data?.online && !!model;
  return (
    <span className="flex flex-col gap-1">
      <Button
        size="sm"
        disabled={!ready || hire.isPending}
        data-testid="office-meet-agent"
        onClick={() => {
          setError(null);
          hire.mutate(
            {
              name: 'Office assistant',
              roleKey: 'personal_assistant',
              seniority: 'junior',
              workstationId,
              runtime: 'direct-model',
              ...(model ? { model } : {}),
              capacity: 1,
            },
            {
              onSuccess: () => navigate('/chat'),
              onError: (e) => setError(e instanceof Error ? e.message : String(e)),
            },
          );
        }}
      >
        {OFFICE_TEXT.states.meetAgent}
      </Button>
      {!ready && <span className="text-xs text-muted">{OFFICE_TEXT.states.checking}</span>}
      {error && (
        <span className="text-xs text-danger" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

/** The office part of the install progress; nothing on the normal way. */
export function OfficeProgress({
  status,
  onRetry,
}: {
  status: InstallerStatus | undefined;
  onRetry?: () => void;
}) {
  const view = officeView(status);
  const pc = status?.workstationName ?? 'This PC';
  switch (view.kind) {
    case 'none':
      return null;
    case 'choices':
      return <OfficeChoices reason={view.reason} />;
    case 'setting-up':
      return (
        <Callout tone="info" role="status" data-testid="office-setting-up" title={OFFICE_TEXT.office.title}>
          <p>{OFFICE_TEXT.office.detail}</p>
        </Callout>
      );
    case 'key':
      return (
        <Callout tone="info" role="status" data-testid="office-key" title={OFFICE_TEXT.key.title}>
          <p>
            {OFFICE_TEXT.key.action}: on {pc}, in the page that opened there. The key stays on that PC; it is
            never sent here.
          </p>
        </Callout>
      );
    case 'failed':
      return (
        <Callout tone="danger" role="alert" data-testid="office-failed" title={view.message}>
          <p>Run the same command again on the PC and it carries on where it stopped.</p>
          {onRetry && (
            <Button size="sm" onClick={onRetry}>
              {OFFICE_TEXT.states.retry}
            </Button>
          )}
        </Callout>
      );
    case 'connected':
      return (
        <Callout tone="success" role="status" data-testid="office-connected">
          <span className="flex flex-wrap items-center gap-3">
            <span>{OFFICE_TEXT.states.connected(pc)}</span>
            {status?.workstationId && <MeetAgent workstationId={status.workstationId} />}
          </span>
        </Callout>
      );
  }
}
