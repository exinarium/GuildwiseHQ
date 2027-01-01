import {
  type AddPasskeyRequest,
  type ApprovalItemDto,
  localStepText,
  type PasskeyRelayDto,
  type WorkstationDto,
  type WorkstationPasskeyDto,
} from '@aom/shared';
import { type PublicKeyCredentialCreationOptionsJSON, startRegistration } from '@simplewebauthn/browser';
import { KeyRound } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { useParams } from 'react-router';
import { errorMessage } from '../api/client.ts';
import { passkeySupport, usePasskeyHeldApproval, webauthnMessage } from '../api/queries/passkey-approval.ts';
import {
  passkeyRegistrationOptions,
  useAddPasskey,
  useRemovePasskey,
  useWorkstationApprovals,
  useWorkstationPasskeys,
} from '../api/queries/passkeys.ts';
import { useWorkstations } from '../api/queries/workstations.ts';
import { DevOpsRequestActions } from '../components/devops/DevOpsRequestActions.tsx';
import { ApprovalsLink, LocalCommand } from '../components/LocalCommand.tsx';
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  EmptyState,
  ErrorBox,
  ListSkeleton,
  PageHeader,
  Panel,
  TextInput,
} from '../components/ui.tsx';
import { GroupSteps } from '../components/WorkstationHoldDeskItem.tsx';
import { RunnerCommand, runnerCommandString } from '../components/workstations/RunnerCommand.tsx';
import { requestCode } from '../lib/approval-challenge.ts';

/*
 * Workstation page > Approvals (R22, DESIGN R18-S2). What the runner holds for a local yes, and the passkeys it may trust.
 * A passkey approves only the routine kinds (PASSKEY_APPROVABLE_KINDS, and for env.ensure and groups only what the runner
 * marks eligible), only once the workstation trusts it (`guildwise-runner passkey trust` on the machine), and only for
 * that workstation and that exact request: each row shows the request code the workstation's own page shows. This page comes from the server, so it can never be the authority:
 * the runner checks every assertion itself, and everything else needs `guildwise-runner approve` on the machine.
 */

const KIND_LABELS: Record<string, string> = {
  group: 'Set up a project (several steps)',
  'deploy.commit_redeploy': 'Redeploy at a new commit',
  'recipe.write': 'Recipe change',
  'test.recipe_egress': 'Internet for test services',
  'deploy.exec': 'Deploy',
  'vault.configure': 'Vault set-up',
  'env.secret': 'Secret reseal',
  'provider.reseal': 'Provider key reseal',
  'devops.task': 'DevOps task',
  'devops.request': 'DevOps request',
  sudo: 'Sudo',
  'release.sign': 'Release signature',
};
const kindLabel = (kind: string) => KIND_LABELS[kind] ?? kind;
const shortId = (id: string) => id.slice(0, 12);
const when = (iso: string) => new Date(iso).toLocaleString();

export function WorkstationApprovals() {
  const { id = '' } = useParams();
  const list = useWorkstations();
  const passkeys = useWorkstationPasskeys(id);
  const approvals = useWorkstationApprovals(id);
  const ws = list.data?.find((w) => w.id === id);
  const support = passkeySupport(passkeys.data?.origin);

  return (
    <>
      <PageHeader
        title="Approvals"
        documentTitle={ws ? `Approvals · ${ws.name}` : 'Approvals'}
        sub={ws?.name}
        back={{ to: '/settings/computers', label: 'Computers' }}
      />
      <Callout className="mb-5" data-testid="approvals-rule">
        The computer decides what runs on it. A passkey can approve only routine things: a redeploy at a new
        commit, a recipe change, internet for test services, an environment check that only installs
        checksum-verified tools or script-free dependencies, and a group made only of these. It works only
        after you trust it on that computer with <RunnerCommand w={ws} sub="passkey trust" />, and each
        approval is bound to that computer and that exact request. Everything else needs{' '}
        <RunnerCommand w={ws} sub="approve" testId="runner-command-approve" /> on the computer itself.
      </Callout>
      <div className="flex flex-col gap-5">
        <HeldPanel id={id} approvals={approvals} rpId={passkeys.data?.rpId} support={support} />
        <PasskeysPanel id={id} passkeys={passkeys} support={support} />
      </div>
    </>
  );
}

function HeldPanel({
  id,
  approvals,
  rpId,
  support,
}: {
  id: string;
  approvals: ReturnType<typeof useWorkstationApprovals>;
  rpId: string | undefined;
  support: string | null;
}) {
  const { approve, busy, error } = usePasskeyHeldApproval(id, rpId);
  const ws = useWorkstations().data?.find((w) => w.id === id);

  const data = approvals.data;
  return (
    <Panel title="Waiting for your yes" data-testid="held-items">
      {approvals.isPending ? (
        <ListSkeleton rows={2} />
      ) : approvals.error ? (
        <ErrorBox error={approvals.error} onRetry={() => void approvals.refetch()} />
      ) : !data?.online ? (
        <Callout tone="warning" role="status">
          This computer is offline. What it holds shows here when its Guildwise app is connected.
        </Callout>
      ) : data.items.length === 0 ? (
        <EmptyState
          title="Nothing waiting"
          description={
            data.reportedAt
              ? 'The computer holds nothing for an approval right now.'
              : 'The computer has not reported anything held since it connected.'
          }
        />
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {data.items.map((item) => (
            <HeldRow
              key={item.id}
              item={item}
              relay={latestRelay(data.relays, item.id)}
              busy={busy === item.id}
              error={error?.itemId === item.id ? error.message : null}
              support={support}
              windowPort={data.windowPort ?? null}
              ws={ws}
              onApprove={() => void approve(item)}
            />
          ))}
        </ul>
      )}
      {data?.online && (data.steps?.length ?? 0) > 0 && (
        <div className="mt-4 flex flex-col gap-3 border-t border-line pt-4" data-testid="local-steps">
          <h3 className="text-sm font-semibold text-fg">Also waiting on this computer</h3>
          <ul className="flex flex-col gap-4">
            {data.steps?.map((s) => (
              <li key={s.key} className="flex flex-col gap-1" data-testid={`local-step-${s.key}`}>
                <p className="text-sm break-words text-fg">{s.summary}</p>
                <LocalCommand
                  command={s.command}
                  kind={s.kind}
                  sentence={localStepText(s.kind, ws?.platform)}
                  testId={`local-step-command-${s.key}`}
                  {...(s.kind === 'devops.ceiling'
                    ? {
                        windowPort: data.windowPort ?? null,
                        anchor: 'ceiling' as const,
                        // the ceiling is raised on the approvals page, never by a command
                        fallback: (
                          <div className="flex flex-col gap-2" data-testid={`local-step-page-${s.key}`}>
                            <p className="text-sm text-muted">{localStepText(s.kind, ws?.platform)}</p>
                            {data.windowPort ? (
                              <ApprovalsLink port={data.windowPort} anchor="ceiling" />
                            ) : null}
                          </div>
                        ),
                      }
                    : {})}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}

/** The DevOps requests a held item waits for: its own, or those of a grouped hold's members. */
const heldRequestIds = (item: ApprovalItemDto): string[] => [
  ...new Set(
    [item.requestId, ...(item.group?.members ?? []).map((m) => m.requestId)].filter((x): x is string => !!x),
  ),
];

const latestRelay = (relays: PasskeyRelayDto[], itemId: string) => relays.find((r) => r.itemId === itemId);

function HeldRow({
  item,
  relay,
  busy,
  error,
  support,
  windowPort,
  ws,
  onApprove,
}: {
  item: ApprovalItemDto;
  relay: PasskeyRelayDto | undefined;
  busy: boolean;
  error: string | null;
  support: string | null;
  windowPort: number | null;
  ws: WorkstationDto | undefined;
  onApprove: () => void;
}) {
  return (
    <li className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0" data-testid={`held-${item.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={item.passkeyApprovable ? 'info' : 'neutral'}>{kindLabel(item.kind)}</Badge>
        <span className="text-xs text-subtle">held since {when(item.createdAt)}</span>
      </div>
      {/* the runner's own words, shown as text */}
      <p className="text-sm break-words text-fg">{item.summary}</p>
      {item.group && <GroupSteps actions={item.group.actions} ranWithout={item.group.ranWithout} />}
      {requestCode(item.requestHash) && (
        <p className="text-xs text-muted" data-testid={`request-code-${item.id}`}>
          Request code <code>{requestCode(item.requestHash)}</code>: the computer's own Approvals page shows
          the same code for this request.
        </p>
      )}
      {item.passkeyApprovable ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={onApprove}
            disabled={busy || !!support}
            data-testid={`approve-${item.id}`}
          >
            <KeyRound aria-hidden="true" className="size-4" />
            {busy ? 'Waiting for the passkey…' : 'Approve with passkey'}
          </Button>
          {support && <span className="text-xs text-subtle">{support}</span>}
        </div>
      ) : (
        <LocalCommand
          command={item.command}
          kind="held"
          windowPort={windowPort}
          heldId={item.id}
          testId={`local-command-${item.id}`}
          fallback={
            <p className="text-sm text-muted" data-testid={`local-only-${item.id}`}>
              Confirm on the computer: <RunnerCommand w={ws} sub={`approve ${item.id}`} />
            </p>
          }
        />
      )}
      {heldRequestIds(item).map((id) => (
        <DevOpsRequestActions key={id} requestId={id} source="approvals" />
      ))}
      {relay && <RelayStatus relay={relay} />}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </li>
  );
}

function RelayStatus({ relay }: { relay: PasskeyRelayDto }) {
  const text = {
    sent: 'Sent to the computer; it checks the passkey itself.',
    accepted: 'The computer accepted the passkey.',
    refused: `The computer refused the passkey: ${relay.error ?? 'refused'}`,
    expired: 'The approval request expired before the computer answered.',
  }[relay.status];
  return (
    <p
      role="status"
      data-testid={`relay-${relay.itemId}`}
      className={relay.status === 'refused' ? 'text-sm text-danger' : 'text-sm text-muted'}
    >
      {text}
    </p>
  );
}

function PasskeysPanel({
  id,
  passkeys,
  support,
}: {
  id: string;
  passkeys: ReturnType<typeof useWorkstationPasskeys>;
  support: string | null;
}) {
  const add = useAddPasskey(id);
  const remove = useRemovePasskey(id);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<WorkstationPasskeyDto | null>(null);
  const [removing, setRemoving] = useState<WorkstationPasskeyDto | null>(null);
  const ws = useWorkstations().data?.find((w) => w.id === id);

  async function onAdd(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return setError('Give the passkey a name.');
    setError(null);
    setAdded(null);
    setBusy(true);
    try {
      // "Confirm it's you" comes first when needed (the API client shows the dialog and retries).
      const o = await passkeyRegistrationOptions(id);
      const response = await startRegistration({
        optionsJSON: o.options as unknown as PublicKeyCredentialCreationOptionsJSON,
      });
      const dto = await add.mutateAsync({
        name: name.trim(),
        registrationToken: o.registrationToken,
        response: response as unknown as AddPasskeyRequest['response'],
      });
      setAdded(dto);
      setName('');
    } catch (err) {
      setError(webauthnMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const list = passkeys.data?.passkeys ?? [];
  return (
    <Panel title="Passkeys" data-testid="passkeys">
      {passkeys.isPending ? (
        <ListSkeleton rows={1} />
      ) : passkeys.error ? (
        <ErrorBox error={passkeys.error} onRetry={() => void passkeys.refetch()} />
      ) : (
        <div className="flex flex-col gap-4">
          {list.length === 0 ? (
            <p className="text-sm text-muted">
              No passkey yet. Without one, approve everything on the computer.
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-line">
              {list.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span className="min-w-0">
                    <span className="block font-medium text-fg">{p.name}</span>
                    <span className="block text-xs text-subtle">
                      id {shortId(p.credentialId)}… · added {when(p.createdAt)}
                    </span>
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setRemoving(p)}
                    aria-label={`Remove passkey ${p.name}`}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {added && (
            <Callout tone="success" role="status" data-testid="passkey-added">
              Added. The computer does not trust it yet: run <RunnerCommand w={ws} sub="passkey trust" /> on
              the computer and trust the passkey whose id starts with{' '}
              <code>{shortId(added.credentialId)}</code>.
            </Callout>
          )}
          <form onSubmit={(e) => void onAdd(e)} className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="flex-1">
              <TextInput
                label="Passkey name"
                id="passkey-name"
                value={name}
                maxLength={80}
                placeholder="For example: work laptop"
                error={error ?? undefined}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={busy || !!support} data-testid="add-passkey">
              {busy ? 'Waiting for the passkey…' : 'Add a passkey'}
            </Button>
          </form>
          {support && <p className="text-xs text-subtle">{support}</p>}
        </div>
      )}
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Remove ${removing?.name ?? 'this passkey'}?`}
        description={`The computer is told to drop it if it has not trusted it yet. A passkey it already trusts stays until you run ${runnerCommandString(ws, 'passkey remove')} on the computer.`}
        confirmLabel="Remove"
        pending={remove.isPending}
        onConfirm={() => {
          if (removing) remove.mutate(removing.id, { onSettled: () => setRemoving(null) });
        }}
      />
    </Panel>
  );
}
