import { COPY_ADDRESS_WORDS, type CopyAddressDto, copyFailureText } from '@aom/shared';
import { Lock } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useCopyAddresses, useIsOwnerCached, useRetryCopyAddress } from '../../api/queries/copy-addresses.ts';
import { Button } from '../ui.tsx';

/** Copies the address; "Copied" for two seconds. Falls back to selecting the text when the clipboard is not allowed. */
function CopyButton({ text, target }: { text: string; target: React.RefObject<HTMLElement | null> }) {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const el = target.current;
      if (el) {
        const r = document.createRange();
        r.selectNodeContents(el);
        const s = window.getSelection();
        s?.removeAllRanges();
        s?.addRange(r);
      }
      return;
    }
    setDone(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setDone(false), 2000);
  };
  return (
    <Button size="sm" onClick={copy} data-testid="copy-address-copy">
      {done ? COPY_ADDRESS_WORDS.copied : COPY_ADDRESS_WORDS.copy}
    </Button>
  );
}

function AddressLink({ address, className }: { address: CopyAddressDto; className?: string }) {
  return (
    <a
      href={address.url}
      target="_blank"
      rel="noopener"
      className={className ?? 'min-w-0 truncate text-brand-text hover:underline'}
      data-testid="copy-address-link"
    >
      {address.host}
    </a>
  );
}

/**
 * The starter's address on the ready screen (np-08) and the project page (w-12): a browser-like frame with the address in
 * the bar. Running shows the link and "Copy"; starting and failed use the words of the setup step "Start a test copy"
 * (np-06, np-07). Nothing is drawn while no copy has been started, or for anyone but the owner.
 */
export function CopyAddressFrame({
  address,
  projectName,
}: {
  address: CopyAddressDto | undefined;
  projectName: string;
}) {
  const retry = useRetryCopyAddress(address?.projectId ?? '');
  const ref = useRef<HTMLSpanElement>(null);
  if (!address || address.state === 'empty') return null;
  const computer = address.computerName ?? 'your computer';
  return (
    <section
      className="overflow-hidden rounded-card border border-line bg-surface"
      data-testid="copy-address-frame"
      data-state={address.state}
      aria-label={COPY_ADDRESS_WORDS.tileTitle}
    >
      <div className="flex items-center gap-2 border-b border-line bg-surface-sunken px-3 py-2 text-sm">
        <Lock aria-hidden="true" className="size-3.5 shrink-0 text-subtle" />
        {address.state === 'running' ? (
          <span ref={ref} className="min-w-0 flex-1 truncate">
            <AddressLink address={address} />
          </span>
        ) : address.state === 'waiting' ? (
          <span className="min-w-0 flex-1 truncate text-muted" data-testid="copy-address-host">
            {address.host}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {address.state === 'running' && <CopyButton text={address.url} target={ref} />}
        {address.state === 'waiting' && (
          <span
            aria-hidden="true"
            className="size-3.5 animate-spin rounded-full border-2 border-line border-t-brand-text"
          />
        )}
      </div>
      <div className="p-4" data-testid="copy-address-body">
        {address.state === 'running' ? (
          <>
            <p className="font-semibold">{projectName}</p>
            <p className="text-sm text-muted">{COPY_ADDRESS_WORDS.running}</p>
          </>
        ) : (
          <>
            <p className="font-semibold">{COPY_ADDRESS_WORDS.startStep}</p>
            {address.state === 'waiting' ? (
              <p className="text-sm text-muted">{COPY_ADDRESS_WORDS.waitingSub(computer)}</p>
            ) : (
              <>
                <p className="text-sm text-danger-text" role="alert" data-testid="copy-address-failure">
                  {address.failure
                    ? copyFailureText(address.failure.code, {
                        computer: address.computerName,
                        detail: address.failure.detail,
                      })
                    : COPY_ADDRESS_WORDS.startStep}
                </p>
                {address.canRetry && (
                  <Button
                    size="sm"
                    className="mt-2"
                    disabled={retry.isPending}
                    onClick={() => retry.mutate(address.id)}
                    data-testid="copy-address-retry"
                  >
                    {COPY_ADDRESS_WORDS.tryAgain}
                  </Button>
                )}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/**
 * The tile on a card's Desk item: "Test copy", "Open it" (the link) and "Try the change". Only while the copy runs: the
 * Desk draws no other state.
 */
export function CopyAddressTile({ address }: { address: CopyAddressDto | undefined }) {
  const ref = useRef<HTMLSpanElement>(null);
  if (!address || address.state !== 'running') return null;
  return (
    <div
      className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-card border border-line bg-surface-sunken px-3 py-2 text-sm"
      data-testid="copy-address-tile"
    >
      <span className="font-medium">{COPY_ADDRESS_WORDS.tileTitle}</span>
      <a
        href={address.url}
        target="_blank"
        rel="noopener"
        className="text-brand-text hover:underline"
        data-testid="copy-address-link"
      >
        {COPY_ADDRESS_WORDS.open}
      </a>
      <span className="text-muted">{COPY_ADDRESS_WORDS.tryChange}</span>
      <span ref={ref} className="sr-only">
        {address.url}
      </span>
      <span className="ml-auto">
        <CopyButton text={address.url} target={ref} />
      </span>
    </div>
  );
}

/**
 * One test copy's address on a line (w-15 Test copies): the link and "Copy" while it runs, the host while it starts, the
 * reason when it failed. Nothing for an empty or missing address.
 */
export function CopyAddressRow({ address }: { address: CopyAddressDto | null | undefined }) {
  const ref = useRef<HTMLSpanElement>(null);
  if (!address || address.state === 'empty') return null;
  return (
    <div
      className="flex min-w-0 items-center gap-2 text-sm"
      data-testid="copy-address-row"
      data-state={address.state}
    >
      {address.state === 'failed' ? (
        <span className="text-danger-text">
          {address.failure
            ? copyFailureText(address.failure.code, {
                computer: address.computerName,
                detail: address.failure.detail,
              })
            : COPY_ADDRESS_WORDS.startStep}
        </span>
      ) : (
        <>
          <Lock aria-hidden="true" className="size-3.5 shrink-0 text-subtle" />
          {address.state === 'running' ? (
            <>
              <span ref={ref} className="min-w-0 flex-1 truncate">
                <AddressLink address={address} />
              </span>
              <CopyButton text={address.url} target={ref} />
            </>
          ) : (
            <span className="min-w-0 flex-1 truncate text-muted" data-testid="copy-address-host">
              {address.host}
            </span>
          )}
        </>
      )}
    </div>
  );
}

/** The starter's frame of a project, loaded for the owner (renders nothing for anyone else). */
export function StarterCopyAddress({ projectId, projectName }: { projectId: string; projectName: string }) {
  // only the owner may see an address: nobody else even asks
  const q = useCopyAddresses(projectId, useIsOwnerCached());
  return (
    <CopyAddressFrame
      address={(Array.isArray(q.data) ? q.data : []).find((a) => a.kind === 'starter')}
      projectName={projectName}
    />
  );
}

/** The tile of one card on its Desk item. */
export function CardCopyTile({ projectId, cardId }: { projectId: string; cardId: string }) {
  const q = useCopyAddresses(projectId, useIsOwnerCached());
  return (
    <CopyAddressTile address={(Array.isArray(q.data) ? q.data : []).find((a) => a.card?.id === cardId)} />
  );
}
