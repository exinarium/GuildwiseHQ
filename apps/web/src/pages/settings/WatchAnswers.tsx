import type { PushDevice, WatchKey } from '@aom/shared';
import { Watch } from 'lucide-react';
import { useEffect, useState } from 'react';
import { deviceHint, errorMessage } from '../../api/client.ts';
import { useMe } from '../../api/queries/auth.ts';
import {
  useRemoveWatchKey,
  useWatchKeyIssue,
  useWatchKeyRenew,
  useWatchKeyState,
} from '../../api/queries/watch.ts';
import { Badge, Button, ButtonLink, ConfirmDialog, Dialog, Panel, useToast } from '../../components/ui.tsx';
import { DEVICE_WORDS } from '../../lib/device-words.ts';

const W = DEVICE_WORDS.watch;
const day = (iso: string) => new Date(iso).toLocaleDateString();
/** The steps to build the Shortcut, until it is published on iCloud. */
export const WATCH_SHORTCUT_HELP = '/help/phones-and-watches#apple-watch-answers';
/** How long the shown key and the copied text stay. */
const SECRET_CLEAR_MS = 60_000;

/**
 * Settings > Phones and watches: the Apple Watch answers panel. Adding and renewing need a passkey on this device; removing
 * does not. The key is shown once.
 */
export function WatchAnswers({ keys, devices }: { keys: WatchKey[]; devices: PushDevice[] }) {
  const [adding, setAdding] = useState(false);
  // No passkey on a computer: the watch is added on the phone.
  const needsPhone =
    deviceHint() === 'computer' && !devices.some((d) => d.passkey || d.mayDecide === 'everything');
  return (
    <Panel title={W.title} padding="none" data-testid="watch-answers">
      <p className="px-4 pt-3 text-sm text-muted">{W.sub}</p>
      {keys.length > 0 ? (
        <ul className="divide-y divide-line">
          {keys.map((k) => (
            <WatchRow key={k.id} k={k} />
          ))}
        </ul>
      ) : (
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <Button variant="primary" data-testid="watch-add" onClick={() => setAdding(true)}>
            {W.add}
          </Button>
          {needsPhone && (
            <p className="text-sm text-muted" data-testid="watch-on-iphone">
              {W.onIphoneHint}{' '}
              <ButtonLink size="sm" variant="secondary" to="/start/devices">
                {W.onIphone}
              </ButtonLink>
            </p>
          )}
        </div>
      )}
      {adding && <AddWatchSheet onClose={() => setAdding(false)} />}
    </Panel>
  );
}

function WatchRow({ k }: { k: WatchKey }) {
  const renew = useWatchKeyRenew();
  const remove = useRemoveWatchKey();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [renewedTo, setRenewedTo] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const line = k.mayDecide === 'nothing' ? W.rowNothing(k.label) : W.row(k.label);
  const used = k.lastUsedAt ? W.lastUsed(day(k.lastUsedAt)) : W.neverUsed;
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3" data-testid="watch-row">
      <Watch aria-hidden="true" className="size-5 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <p className="text-base text-fg">{line}</p>
        <p className="text-sm text-muted">
          {used} · {W.ends(day(k.expiresAt))}
        </p>
        {k.state === 'expired' && (
          <p className="text-sm text-warning" data-testid="watch-ended">
            {W.ended}
          </p>
        )}
        {renewedTo && (
          <p className="text-sm text-success" role="status" data-testid="watch-renewed">
            {W.renewed(day(renewedTo))}
          </p>
        )}
        {problem && (
          <p role="alert" className="text-sm text-danger">
            {problem}
          </p>
        )}
      </div>
      {k.state === 'expired' ? <Badge tone="warning">{W.renew}</Badge> : null}
      <Button
        size="sm"
        data-testid="watch-renew"
        loading={renew.isPending}
        onClick={() => {
          setProblem(null);
          renew.mutate(k.id, {
            onSuccess: (r) => setRenewedTo(r.expiresAt),
            onError: (e) => setProblem(errorMessage(e)),
          });
        }}
      >
        {W.renew}
      </Button>
      <Button
        size="sm"
        data-testid="watch-remove"
        aria-label={`${W.remove} ${k.label}`}
        onClick={() => setConfirming(true)}
      >
        {W.remove}
      </Button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={W.removeTitle}
        description={W.removeBody}
        confirmLabel={W.remove}
        pending={remove.isPending}
        onConfirm={() =>
          remove.mutate(k.id, {
            onSuccess: () => {
              setConfirming(false);
              toast.success(W.removed);
            },
            onError: (e) => {
              setConfirming(false);
              setProblem(errorMessage(e));
            },
          })
        }
      />
    </li>
  );
}

/** The sheet: name the watch, confirm with a passkey, copy the key once, then wait for the first run on the watch. */
export function AddWatchSheet({ onClose }: { onClose: () => void }) {
  const me = useMe();
  const firstName = me.data?.user.displayName.split(' ')[0] ?? '';
  const [label, setLabel] = useState('');
  const [touched, setTouched] = useState(false);
  const issue = useWatchKeyIssue();
  const [secret, setSecret] = useState<string | null>(null);
  const [keyId, setKeyId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const state = useWatchKeyState(keyId);
  const shownLabel = touched ? label : label || (firstName ? W.defaultLabel(firstName) : '');

  // The key leaves the page (and the clipboard, when this page put it there) after 60 s.
  useEffect(() => {
    if (!secret) return;
    const t = setTimeout(() => {
      setSecret(null);
      if (copied) void navigator.clipboard?.writeText('').catch(() => undefined);
      setCopied(false);
    }, SECRET_CLEAR_MS);
    return () => clearTimeout(t);
  }, [secret, copied]);

  const connected = state.data?.state === 'active';
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={W.sheetTitle}
      description={W.advice}
    >
      <div className="space-y-4" data-testid="watch-sheet">
        {!keyId ? (
          <>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="watch-label" className="text-sm font-medium text-fg">
                {W.label}
              </label>
              <input
                id="watch-label"
                data-testid="watch-label"
                className="rounded-control border border-line bg-surface px-3 py-2 text-base text-fg"
                maxLength={60}
                value={shownLabel}
                onChange={(e) => {
                  setTouched(true);
                  setLabel(e.target.value);
                }}
              />
            </div>
            <Button
              variant="primary"
              data-testid="watch-confirm"
              disabled={!shownLabel.trim()}
              loading={issue.isPending}
              onClick={() =>
                issue.mutate(shownLabel.trim(), {
                  onSuccess: (r) => {
                    setSecret(r.secret);
                    setKeyId(r.key.id);
                  },
                })
              }
            >
              {W.confirm}
            </Button>
            {issue.isError && (
              <p role="alert" className="text-sm text-danger">
                {errorMessage(issue.error)}
              </p>
            )}
          </>
        ) : (
          <>
            {secret && (
              <div className="space-y-2">
                <p className="text-sm font-medium text-fg">{W.secretTitle}</p>
                <p className="text-sm text-muted">{W.secretHint}</p>
                <code
                  className="block break-all rounded-control bg-sunken px-3 py-2 text-sm text-fg"
                  data-testid="watch-secret"
                >
                  {secret}
                </code>
                <Button
                  size="sm"
                  data-testid="watch-copy"
                  onClick={() =>
                    void navigator.clipboard
                      ?.writeText(secret)
                      .then(() => setCopied(true))
                      .catch(() => undefined)
                  }
                >
                  {W.copy}
                </Button>
                {copied && <p className="text-sm text-muted">{W.copied}</p>}
                <p className="text-xs text-subtle">{W.clipboardWarning}</p>
              </div>
            )}
            <ButtonLink size="sm" variant="secondary" to={WATCH_SHORTCUT_HELP}>
              {W.install}
            </ButtonLink>
            {connected ? (
              <p className="text-sm text-success" role="status" data-testid="watch-connected">
                {W.connected(state.data?.label ?? shownLabel)}
              </p>
            ) : (
              <p className="text-sm text-muted" role="status" data-testid="watch-waiting">
                {W.waiting}
              </p>
            )}
            <Button variant={connected ? 'primary' : 'ghost'} onClick={onClose}>
              {W.done}
            </Button>
          </>
        )}
      </div>
    </Dialog>
  );
}
