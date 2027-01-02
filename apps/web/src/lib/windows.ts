import { useEffect, useState } from 'react';

/** The tour's own card and its continue offer carry this attribute and do not count as a window. */
export const TOUR_UI_ATTR = 'data-tour-ui';

const OPEN_WINDOW =
  `[role="dialog"]:not([data-state="closed"]):not([${TOUR_UI_ATTR}]),` +
  `[role="alertdialog"]:not([data-state="closed"]):not([${TOUR_UI_ATTR}])`;

/** Whether a dialog or other window (a Radix dialog, popover or an inline confirmation) is open on the page now. */
export const anyWindowOpen = (): boolean =>
  typeof document !== 'undefined' && !!document.querySelector(OPEN_WINDOW);

/** True while a dialog or other window is open; watches the page only while `enabled`. */
export function useAnyWindowOpen(enabled: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return;
    const check = () => setOpen(anyWindowOpen());
    check();
    const mo = new MutationObserver(check);
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role', 'data-state'],
    });
    return () => mo.disconnect();
  }, [enabled]);
  return enabled && open;
}
