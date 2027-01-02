import { API_SCOPE_LABEL, API_SCOPES, type ApiScope } from '@aom/shared';
import { useState } from 'react';
import {
  useCreateOrgApiKey,
  useOrgApiKeyAudit,
  useOrgApiKeys,
  useRevokeOrgApiKey,
} from '../../api/queries/org-api-keys.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { formatDateTime } from '../../lib/time.ts';
import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  EmptyState,
  ErrorBox,
  ListSkeleton,
  Panel,
  TextInput,
} from '../ui.tsx';

/** Organization API keys for the public API. Owner and Admins see the page; only the Owner creates keys. */
export function ApiKeysTab({ canCreate }: { canCreate: boolean }) {
  const keys = useOrgApiKeys();
  const revoke = useRevokeOrgApiKey();
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);
  const [auditOf, setAuditOf] = useState<string | null>(null);

  return (
    <Panel
      title="API keys"
      actions={
        canCreate ? (
          <Button variant="primary" onClick={() => setCreating(true)} data-testid="new-api-key">
            New key
          </Button>
        ) : undefined
      }
      padding="none"
    >
      <p className="px-4 pt-3 text-sm text-subtle">
        A key acts as its own named operator (<code>api-key:&lt;name&gt;</code>), never as you. Keys for the
        blog agents are on Platform &gt; API keys.
      </p>
      {keys.isPending && (
        <div className="p-4">
          <ListSkeleton label="Loading API keys" rows={2} />
        </div>
      )}
      {keys.isError && <ErrorBox error={keys.error} onRetry={() => keys.refetch()} />}
      {keys.data?.length === 0 && (
        <EmptyState
          bare
          title="No API keys"
          description="Create a key to let a script or tool use the public API."
        />
      )}
      <ul className="divide-y divide-line text-sm" data-testid="api-keys">
        {keys.data?.map((k) => (
          <li key={k.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
            <div className="min-w-[12rem] flex-1">
              <p className="font-medium text-fg">{k.name}</p>
              <p className="font-mono text-xs text-subtle">{k.prefix}…</p>
              <p className="text-xs text-subtle">{k.scopes.join(', ')}</p>
            </div>
            <Badge tone={k.status === 'active' ? 'success' : 'neutral'}>{k.status}</Badge>
            <p className="w-44 text-xs text-subtle">
              {k.lastUsedAt ? `last used ${formatDateTime(k.lastUsedAt)}` : 'never used'}
              <br />
              expires {formatDateTime(k.expiresAt)}
            </p>
            <Button size="sm" onClick={() => setAuditOf(k.id)}>
              Audit
            </Button>
            {k.status !== 'revoked' && (
              <Button size="sm" variant="danger" onClick={() => setRevoking({ id: k.id, name: k.name })}>
                Revoke
              </Button>
            )}
          </li>
        ))}
      </ul>
      {creating && <CreateKeyDialog onClose={() => setCreating(false)} />}
      <ConfirmDialog
        open={!!revoking}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke ${revoking?.name ?? 'this key'}?`}
        description="The key stops working on its next request. It stays in the list for the audit trail."
        confirmLabel="Revoke key"
        pending={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id, { onSuccess: () => setRevoking(null) })}
      />
      {auditOf && <AuditDialog id={auditOf} onClose={() => setAuditOf(null)} />}
    </Panel>
  );
}

function CreateKeyDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateOrgApiKey();
  const projects = useProjects();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiScope[]>([]);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  // The secret lives in this component's state only, never in the query cache; closing the dialog drops it.
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  if (secret)
    return (
      <Dialog
        open
        onOpenChange={() => onClose()}
        title="Copy your key now"
        dismissible={false}
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <p className="text-sm text-subtle">You will not see this key again.</p>
        <code
          className="mt-2 block break-all rounded bg-neutral-soft p-2 text-xs"
          data-testid="new-key-secret"
        >
          {secret}
        </code>
        <Button
          className="mt-2"
          onClick={() => {
            void navigator.clipboard?.writeText(secret);
            setCopied(true);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </Dialog>
    );

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="New API key"
      footer={
        <Button
          variant="primary"
          loading={create.isPending}
          disabled={!name.trim() || scopes.length === 0 || projectIds.length === 0}
          onClick={() =>
            create.mutate(
              { name: name.trim(), scopes, projectIds },
              { onSuccess: (r) => setSecret(r.secret) },
            )
          }
        >
          Create key
        </Button>
      }
    >
      <TextInput label="Name" value={name} onChange={(e) => setName(e.target.value)} />
      <fieldset className="mt-3">
        <legend className="text-sm font-medium">Scopes</legend>
        {API_SCOPES.map((s) => (
          <label key={s} className="flex items-start gap-2 py-0.5 text-sm">
            <input
              type="checkbox"
              checked={scopes.includes(s)}
              onChange={() => setScopes(toggle(scopes, s))}
            />
            <span>
              <code>{s}</code> <span className="text-subtle">{API_SCOPE_LABEL[s]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset className="mt-3">
        <legend className="text-sm font-medium">Projects</legend>
        {projects.data?.map((p) => (
          <label key={p.id} className="flex items-center gap-2 py-0.5 text-sm">
            <input
              type="checkbox"
              checked={projectIds.includes(p.id)}
              onChange={() => setProjectIds(toggle(projectIds, p.id))}
            />
            {p.name}
          </label>
        ))}
      </fieldset>
      {create.isError && <ErrorBox error={create.error} />}
    </Dialog>
  );
}

function AuditDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const audit = useOrgApiKeyAudit(id);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="Key audit" size="lg">
      {audit.isPending && <ListSkeleton label="Loading audit" rows={3} />}
      {audit.isError && <ErrorBox error={audit.error} />}
      <ul className="divide-y divide-line text-xs" data-testid="api-key-audit">
        {audit.data?.map((e) => (
          <li key={`${e.at}|${e.kind}|${e.what}|${e.result}`} className="flex gap-3 py-1.5">
            <span className="w-40 text-subtle">{formatDateTime(e.at)}</span>
            <span className="flex-1">{e.what}</span>
            <span className="text-subtle">{e.actor}</span>
            <span>{e.result}</span>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
