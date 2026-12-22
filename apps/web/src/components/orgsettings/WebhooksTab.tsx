import { effectiveScopes, PUBLIC_EVENT_FAMILIES, type WebhookSubscriptionDto } from '@aom/shared';
import { useState } from 'react';
import { useOrgApiKeys } from '../../api/queries/org-api-keys.ts';
import {
  useCreateOrgWebhook,
  useDeleteOrgWebhook,
  useOrgWebhooks,
  usePingOrgWebhook,
  useRedeliver,
  useRotateOrgWebhookSecret,
  useUpdateOrgWebhook,
  useWebhookDeliveries,
} from '../../api/queries/webhooks.ts';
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

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Outgoing webhooks of the public API: Owner and Admins manage every subscription of the organization. */
export function WebhooksTab() {
  const hooks = useOrgWebhooks();
  const keys = useOrgApiKeys();
  const create = useCreateOrgWebhook();
  const update = useUpdateOrgWebhook();
  const rotate = useRotateOrgWebhookSecret();
  const remove = useDeleteOrgWebhook();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<WebhookSubscriptionDto | null>(null);
  const [logOf, setLogOf] = useState<WebhookSubscriptionDto | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const eligible = (keys.data ?? []).filter(
    (k) => k.status === 'active' && effectiveScopes(k.scopes).has('events:subscribe'),
  );

  return (
    <Panel
      title="Outgoing webhooks"
      padding="none"
      actions={
        <Button
          variant="primary"
          onClick={() => setCreating(true)}
          disabled={eligible.length === 0}
          data-testid="new-webhook"
        >
          New webhook
        </Button>
      }
      data-testid="webhooks-tab"
    >
      <p className="px-4 pt-3 text-sm text-subtle">
        Signed events are posted to your URL. Deliveries are at least once: deduplicate by the event id. A
        webhook belongs to an API key and receives only what that key may see.
        {eligible.length === 0 && ' Create an API key with the events:subscribe scope first (API keys tab).'}
      </p>
      {hooks.isLoading && <ListSkeleton rows={2} />}
      {hooks.isError && <ErrorBox error={hooks.error} onRetry={() => hooks.refetch()} />}
      {hooks.data?.length === 0 && <EmptyState title="No webhooks yet" />}
      <ul className="divide-y divide-line text-sm">
        {hooks.data?.map((w) => (
          <li
            key={w.id}
            className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3"
            data-testid="webhook-row"
          >
            <div className="min-w-[12rem] flex-1">
              <p className="font-medium text-fg">{hostOf(w.url)}</p>
              <p className="text-xs text-subtle">{w.types.join(', ')}</p>
              <p className="text-xs text-subtle">key {w.keyName ?? w.keyId}</p>
            </div>
            <Badge tone={w.status === 'active' ? 'success' : 'neutral'}>
              {w.status === 'active' ? 'active' : `off: ${w.disabledReason ?? 'paused'}`}
            </Badge>
            <p className="w-40 text-xs text-subtle">
              {w.lastSuccessAt ? `last success ${formatDateTime(w.lastSuccessAt)}` : 'no success yet'}
            </p>
            <Button
              size="sm"
              data-testid="webhook-pause"
              onClick={() =>
                update.mutate({ id: w.id, status: w.status === 'active' ? 'disabled' : 'active' })
              }
            >
              {w.status === 'active' ? 'Pause' : 'Resume'}
            </Button>
            <Button
              size="sm"
              data-testid="webhook-rotate"
              onClick={() => rotate.mutate(w.id, { onSuccess: (r) => setSecret(r.secret) })}
            >
              Rotate secret
            </Button>
            <Button size="sm" onClick={() => setLogOf(w)}>
              Deliveries
            </Button>
            <Button size="sm" variant="danger" data-testid="webhook-delete" onClick={() => setDeleting(w)}>
              Delete
            </Button>
          </li>
        ))}
      </ul>
      {creating && (
        <CreateDialog
          keys={eligible.map((k) => ({ id: k.id, name: k.name, scopes: [...effectiveScopes(k.scopes)] }))}
          onClose={() => setCreating(false)}
          error={create.error}
          onCreate={(v) =>
            create.mutate(v, {
              onSuccess: (r) => {
                setCreating(false);
                setSecret(r.secret);
              },
            })
          }
        />
      )}
      {secret && (
        <Dialog open onOpenChange={() => setSecret(null)} title="Signing secret">
          <p className="text-sm">Copy it now. You will not see it again.</p>
          <code className="mt-2 block break-all rounded bg-sunken p-2 text-xs" data-testid="webhook-secret">
            {secret}
          </code>
          <div className="mt-3 flex justify-end">
            <Button onClick={() => setSecret(null)}>Done</Button>
          </div>
        </Dialog>
      )}
      {deleting && (
        <ConfirmDialog
          open
          onOpenChange={() => setDeleting(null)}
          title="Delete webhook"
          description={`Delete the webhook for ${hostOf(deleting.url)} and its delivery log?`}
          confirmLabel="Delete"
          onConfirm={() => remove.mutate(deleting.id, { onSuccess: () => setDeleting(null) })}
        />
      )}
      {logOf && <DeliveriesDrawer hook={logOf} onClose={() => setLogOf(null)} />}
    </Panel>
  );
}

function CreateDialog(props: {
  keys: { id: string; name: string; scopes: string[] }[];
  onClose: () => void;
  onCreate: (v: { keyId: string; url: string; types: string[] }) => void;
  error: unknown;
}) {
  const [keyId, setKeyId] = useState(props.keys[0]?.id ?? '');
  const [url, setUrl] = useState('');
  const [families, setFamilies] = useState<string[]>(['card']);
  const key = props.keys.find((k) => k.id === keyId);
  const offered = Object.entries(PUBLIC_EVENT_FAMILIES).filter(([, scope]) => key?.scopes.includes(scope));
  return (
    <Dialog open onOpenChange={props.onClose} title="New webhook">
      <div className="space-y-3 text-sm">
        <label className="block">
          Key
          <select
            className="mt-1 w-full rounded border border-line bg-surface p-2"
            value={keyId}
            onChange={(e) => setKeyId(e.target.value)}
            data-testid="webhook-key"
          >
            {props.keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name}
              </option>
            ))}
          </select>
        </label>
        <TextInput
          label="URL (https)"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          data-testid="webhook-url"
        />
        <fieldset>
          <legend>Events</legend>
          {offered.map(([f]) => (
            <label key={f} className="mr-4">
              <input
                type="checkbox"
                checked={families.includes(f)}
                onChange={(e) =>
                  setFamilies(e.target.checked ? [...families, f] : families.filter((x) => x !== f))
                }
              />{' '}
              {f}
            </label>
          ))}
        </fieldset>
        {props.error != null && <ErrorBox error={props.error} />}
        <div className="flex justify-end gap-2">
          <Button onClick={props.onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!keyId || !url || families.length === 0}
            data-testid="webhook-create"
            onClick={() => props.onCreate({ keyId, url, types: families.map((f) => `${f}.*`) })}
          >
            Create
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function DeliveriesDrawer({ hook, onClose }: { hook: WebhookSubscriptionDto; onClose: () => void }) {
  const [status, setStatus] = useState('');
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors[cursors.length - 1] ?? null;
  const list = useWebhookDeliveries(hook.id, status, cursor);
  const redeliver = useRedeliver(hook.id);
  const ping = usePingOrgWebhook(hook.id);
  return (
    <Dialog open onOpenChange={onClose} title={`Deliveries: ${hostOf(hook.url)}`} size="lg">
      <div className="space-y-3 text-sm" data-testid="deliveries-drawer">
        <div className="flex items-center gap-2">
          <select
            className="rounded border border-line bg-surface p-1"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setCursors([]);
            }}
          >
            <option value="">all</option>
            <option value="pending">pending</option>
            <option value="delivered">delivered</option>
            <option value="failed">failed</option>
          </select>
          <Button size="sm" onClick={() => ping.mutate()}>
            Send a test event
          </Button>
        </div>
        {list.isError && <ErrorBox error={list.error} />}
        <ul className="divide-y divide-line">
          {list.data?.data.map((d) => (
            <li key={d.id} className="py-2">
              <div className="flex items-center gap-3">
                <span className="font-mono text-xs">{d.eventId}</span>
                <span>{d.type}</span>
                <Badge tone={d.status === 'delivered' ? 'success' : 'neutral'}>{d.status}</Badge>
                {d.status !== 'pending' && (
                  <Button size="sm" data-testid="delivery-redeliver" onClick={() => redeliver.mutate(d.id)}>
                    Redeliver
                  </Button>
                )}
              </div>
              <ul className="ml-4 text-xs text-subtle">
                {d.attemptLog.map((a) => (
                  <li key={`${a.attempt}-${a.at}`}>
                    #{a.attempt} {formatDateTime(a.at)} {a.httpStatus ?? a.error ?? ''} {a.durationMs} ms
                    {a.nextAttemptAt ? `, next ${formatDateTime(a.nextAttemptAt)}` : ''}
                    {a.redelivery ? ' (redelivery)' : ''}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        <div className="flex justify-between">
          <Button size="sm" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>
            Newer
          </Button>
          <Button
            size="sm"
            disabled={!list.data?.nextCursor}
            onClick={() => list.data?.nextCursor && setCursors([...cursors, list.data.nextCursor])}
          >
            Older
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
