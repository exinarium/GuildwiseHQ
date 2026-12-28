import { useEffect, useRef, useState } from 'react';

/** How a Settings row is open: the connect flow, the manage view, or closed. */
export type RowOpen = 'connect' | 'manage' | null;

/**
 * The mode a row a deep link names opens in. `connect` in the link always opens the connect flow.
 * Otherwise the row's state decides, but only once it is known: while it is still loading the
 * answer is `undefined` (wait), so a connected account never opens as Connect for a moment.
 */
export function deepLinkMode(
  connect: boolean,
  idle: boolean,
  ready: boolean,
): 'connect' | 'manage' | undefined {
  if (connect) return 'connect';
  if (!ready) return undefined;
  return idle ? 'connect' : 'manage';
}

/**
 * The open state of a Settings row. A row a deep link names (`hit`) opens once, in the mode
 * `deepLinkMode` gives as soon as it is known; any other row starts as `fallback` says.
 * A click before the state is known wins: the row then does not open by itself.
 */
export function useDeepLinkOpen(
  hit: boolean,
  mode: 'connect' | 'manage' | undefined,
  fallback: () => RowOpen,
): [RowOpen, (next: RowOpen) => void] {
  const [open, setOpenState] = useState<RowOpen>(() => (hit ? (mode ?? null) : fallback()));
  const pending = useRef(hit && mode === undefined);
  useEffect(() => {
    if (pending.current && mode !== undefined) {
      pending.current = false;
      setOpenState(mode);
    }
  }, [mode]);
  const setOpen = (next: RowOpen) => {
    pending.current = false;
    setOpenState(next);
  };
  return [open, setOpen];
}
