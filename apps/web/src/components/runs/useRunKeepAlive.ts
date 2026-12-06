import type { RunEnvironmentDto } from '@aom/shared';
import { useEffect, useRef } from 'react';
import { useTouchRun } from '../../api/queries/runs.ts';

/** How often a visible panel keeps its environment alive. */
export const KEEP_ALIVE_MS = 5 * 60_000;

/**
 * While the panel of a manual environment is open and the tab is visible, it tells the server every 5 minutes that the
 * environment is in use, so it does not stop for being idle. A hidden tab sends nothing: the idle timeout runs.
 */
export function useRunKeepAlive(env: Pick<RunEnvironmentDto, 'id' | 'canTouch'> | undefined): void {
  const touch = useTouchRun();
  const mutate = useRef(touch.mutate);
  mutate.current = touch.mutate;
  const id = env?.canTouch ? env.id : undefined;
  useEffect(() => {
    if (!id) return;
    const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
    const ping = () => {
      if (visible()) mutate.current(id);
    };
    ping();
    const t = setInterval(ping, KEEP_ALIVE_MS);
    const onVisible = () => {
      if (visible()) ping();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [id]);
}
