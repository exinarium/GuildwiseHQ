import { withCeoName } from '@aom/shared';
import * as RadixDialog from '@radix-ui/react-dialog';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useMe } from '../../api/queries/auth.ts';
import { useSetTour } from '../../api/queries/tour.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import { BRAND } from '../../brand.ts';
import { helpBase, helpPath } from '../../help/articles.ts';
import { useOrgTerms } from '../../lib/terms.ts';
import { stepUnavailable, type TourStep, tourRoleOf, tourSteps, WORKSTATION_OFFER } from '../../lib/tour.ts';
import { videoForNav } from '../../lib/videos.ts';
import { anyWindowOpen, useAnyWindowOpen } from '../../lib/windows.ts';
import { useCeoName } from '../ceo/useCeoName.ts';
import { Button } from '../ui.tsx';
import { type TourApi, TourContext } from './TourContext.tsx';
import { TourVideo } from './TourVideo.tsx';

/** How far the lit-up area reaches past the element, and the gap between it and the card. */
const PAD = 6;
const GAP = 14;
const EDGE = 12;
const CARD_W = 360;
/** How long a step waits for its element before it is skipped (the drawer slides in, a page renders). */
export const TOUR_TARGET_GRACE_MS = 1000;
/**
 * How long the screen must stay clear (not held, no window open) before the tour opens on its own or offers to
 * continue: a window the page opens at once (the add-a-computer window) mounts its portal a render later.
 */
export const TOUR_SETTLE_MS = 400;

/**
 * Set in this tab while the tour runs (value: the user id), removed when it ends. It survives a reload but not a new
 * tab or a new sign-in elsewhere, which is how a reload in the middle of the tour is told apart from a new login.
 */
export const TOUR_RUNNING_KEY = `${BRAND.storagePrefix}-tour-running`;

const readRunning = (): string | null => {
  try {
    return sessionStorage.getItem(TOUR_RUNNING_KEY);
  } catch {
    return null;
  }
};
const markRunning = (userId: string) => {
  try {
    sessionStorage.setItem(TOUR_RUNNING_KEY, userId);
  } catch {
    // storage blocked: there is simply no continue offer after a reload
  }
};
const clearRunning = () => {
  try {
    sessionStorage.removeItem(TOUR_RUNNING_KEY);
  } catch {
    // storage blocked
  }
};

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const sameBox = (a: Box | null, b: Box | null): boolean =>
  a === b ||
  (!!a && !!b && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height);

/** The element a step lights up, and where it is now (tracked every frame: the drawer slides, the page scrolls). */
function useTargetBox(target: string | undefined, active: boolean): { box: Box | null; found: boolean } {
  const [state, setState] = useState<{ box: Box | null; found: boolean }>({ box: null, found: false });
  useEffect(() => {
    if (!active || !target) {
      setState({ box: null, found: false });
      return;
    }
    let raf = 0;
    let scrolled = false;
    const tick = () => {
      const el = document.querySelector<HTMLElement>(`[data-tour="${target}"]`);
      if (el) {
        if (!scrolled) {
          scrolled = true;
          el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }
        const r = el.getBoundingClientRect();
        const box =
          r.width > 0 || r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
        setState((s) => (s.found && sameBox(s.box, box) ? s : { box, found: true }));
      } else setState((s) => (s.found || s.box ? { box: null, found: false } : s));
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [target, active]);
  return state;
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, hi));

/** Where the card goes: beside the lit-up element when there is room, else below or above it; a sheet on a phone. */
function place(
  box: Box | null,
  card: { w: number; h: number },
  vw: number,
  vh: number,
): { left: number; top: number; width: number } {
  if (vw < 640) {
    const width = vw - EDGE * 2;
    const lowTarget = box ? box.top + box.height / 2 > vh * 0.5 : false;
    return { left: EDGE, width, top: lowTarget ? EDGE : Math.max(EDGE, vh - card.h - EDGE) };
  }
  const width = Math.min(CARD_W, vw - EDGE * 2);
  if (!box) return { left: (vw - width) / 2, top: Math.max(EDGE, (vh - card.h) / 2), width };
  const cy = clamp(box.top + box.height / 2 - card.h / 2, EDGE, vh - card.h - EDGE);
  const cx = clamp(box.left + box.width / 2 - width / 2, EDGE, vw - width - EDGE);
  const right = box.left + box.width + PAD + GAP;
  if (right + width <= vw - EDGE) return { left: right, top: cy, width };
  const below = box.top + box.height + PAD + GAP;
  if (below + card.h <= vh - EDGE) return { left: cx, top: below, width };
  const above = box.top - PAD - GAP - card.h;
  if (above >= EDGE) return { left: cx, top: above, width };
  const left = box.left - PAD - GAP - width;
  if (left >= EDGE) return { left, top: cy, width };
  return { left: (vw - width) / 2, top: Math.max(EDGE, (vh - card.h) / 2), width };
}

function Card({
  step,
  index,
  total,
  last,
  hasBack,
  box,
  found,
  offer,
  onNext,
  onBack,
  onSkip,
  onOffer,
  onRead,
}: {
  step: TourStep;
  /** The position among the steps that are shown (skipped steps do not count). */
  index: number;
  total: number;
  last: boolean;
  hasBack: boolean;
  box: Box | null;
  found: boolean;
  offer: boolean;
  onNext: () => void;
  onBack: () => void;
  onSkip: () => void;
  onOffer: () => void;
  onRead: () => void;
}) {
  const ceoName = useCeoName();
  const ref = useRef<HTMLDivElement>(null);
  const t = useOrgTerms();
  const base = helpBase(useLocation().pathname);
  const [size, setSize] = useState({ w: CARD_W, h: 220 });
  const [videoShown, setVideoShown] = useState(false);
  const [vp, setVp] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => {
    const on = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measure again whenever the text changes
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setSize((s) => (s.h === el.offsetHeight ? s : { w: el.offsetWidth, h: el.offsetHeight }));
  }, [step.id, vp.w, offer, videoShown]);
  const sectionVideo = videoForNav(step.videoNav ?? step.id);
  const at = place(found ? box : null, size, vp.w, vp.h);
  const pct = Math.round(((index + 1) / total) * 100);
  return (
    <RadixDialog.Content
      ref={ref}
      data-testid="tour"
      data-tour-ui=""
      data-step={step.id}
      aria-labelledby="tour-title"
      aria-describedby="tour-body"
      onInteractOutside={(e) => e.preventDefault()}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        ref.current?.querySelector<HTMLElement>('[data-tour-primary]')?.focus();
      }}
      onEscapeKeyDown={(e) => {
        e.preventDefault();
        onSkip();
      }}
      style={{ left: at.left, top: at.top, width: at.width }}
      className="fixed z-[81] flex max-h-[calc(100dvh-24px)] flex-col gap-3 overflow-y-auto rounded-dialog border border-line bg-surface p-4 text-fg shadow-lg outline-none transition-[left,top] duration-200 ease-out motion-reduce:transition-none sm:p-5"
    >
      <div className="flex items-center justify-between gap-3">
        <p
          className="tnum text-xs font-semibold tracking-wide text-brand-text uppercase"
          data-testid="tour-progress"
        >
          Step {index + 1} of {total}
        </p>
        <button
          type="button"
          onClick={onSkip}
          data-testid="tour-skip"
          className="-mr-2 inline-flex min-h-8 items-center rounded-control px-2 text-sm font-medium text-muted hover:bg-sunken hover:text-fg [@media(pointer:coarse)]:min-h-11"
        >
          Skip tour
        </button>
      </div>
      <div
        role="progressbar"
        aria-label="Tour progress"
        aria-valuemin={1}
        aria-valuemax={total}
        aria-valuenow={index + 1}
        aria-valuetext={`Step ${index + 1} of ${total}`}
        className="h-1 overflow-hidden rounded-full bg-sunken"
      >
        <div
          className="h-full rounded-full bg-brand transition-[width] duration-200 motion-reduce:transition-none"
          style={{ width: `${pct}%` }}
        />
      </div>
      <div aria-live="polite" className="flex flex-col gap-1.5">
        <RadixDialog.Title id="tour-title" data-testid="tour-title" className="text-lg font-semibold text-fg">
          {step.id === 'vaults' ? t.vaultsPage : withCeoName(t.reword(step.title), ceoName)}
        </RadixDialog.Title>
        <RadixDialog.Description id="tour-body" className="text-base text-muted">
          {withCeoName(t.reword(step.body), ceoName)}
          {last && offer && ` ${t.reword(WORKSTATION_OFFER.text)}`}
        </RadixDialog.Description>
        {step.video && <TourVideo onShown={setVideoShown} />}
        {!step.video && sectionVideo && (
          <TourVideo key={sectionVideo.slug} slug={sectionVideo.slug} onShown={setVideoShown} />
        )}
        {step.more && (
          <Link
            to={helpPath(step.more, base)}
            onClick={onRead}
            data-testid="tour-more"
            className="mt-0.5 w-fit text-sm font-medium text-brand-text underline-offset-2 hover:underline"
          >
            Read more in Help
          </Link>
        )}
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
        {hasBack && (
          <Button variant="ghost" onClick={onBack} data-testid="tour-back" className="max-sm:w-full">
            Back
          </Button>
        )}
        {last && offer ? (
          <>
            <Button variant="secondary" onClick={onNext} data-testid="tour-next" className="max-sm:w-full">
              Not now
            </Button>
            <Button
              variant="primary"
              onClick={onOffer}
              data-tour-primary
              data-testid="tour-offer"
              className="max-sm:w-full"
            >
              {WORKSTATION_OFFER.label}
            </Button>
          </>
        ) : (
          <Button
            variant="primary"
            onClick={onNext}
            data-tour-primary
            data-testid="tour-next"
            className="max-sm:w-full"
          >
            {last ? 'Finish' : (step.nextLabel ?? 'Next')}
          </Button>
        )}
      </div>
    </RadixDialog.Content>
  );
}

/** After a reload in the middle of the tour: carry on at the saved step, or stop (stored as skipped). */
function ContinueOffer({
  step,
  total,
  onContinue,
  onStop,
}: {
  /** The saved step, 1-based. */
  step: number;
  total: number;
  onContinue: () => void;
  onStop: () => void;
}) {
  const t = useOrgTerms();
  return (
    <RadixDialog.Content
      data-testid="tour-continue-offer"
      data-tour-ui=""
      aria-labelledby="tour-continue-title"
      aria-describedby="tour-continue-body"
      onInteractOutside={(e) => e.preventDefault()}
      onEscapeKeyDown={(e) => {
        e.preventDefault();
        onStop();
      }}
      className="fixed top-1/2 left-1/2 z-[81] flex w-[min(360px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-dialog border border-line bg-surface p-4 text-fg shadow-lg outline-none sm:p-5"
    >
      <RadixDialog.Title id="tour-continue-title" className="text-lg font-semibold text-fg">
        Continue the tour?
      </RadixDialog.Title>
      <RadixDialog.Description id="tour-continue-body" className="text-base text-muted">
        {t.reword(`You were at step ${step} of ${total}.`)}
      </RadixDialog.Description>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
        <Button variant="secondary" onClick={onStop} data-testid="tour-stop" className="max-sm:w-full">
          Stop
        </Button>
        <Button variant="primary" onClick={onContinue} data-testid="tour-continue" className="max-sm:w-full">
          Continue
        </Button>
      </div>
    </RadixDialog.Content>
  );
}

/**
 * The first-login tour: a spotlight on the real elements of the screen, one step at a time, with Next, Back and Skip.
 * Where the user is in it is kept on the server (`me.user.tour`), so it does not come back on another device and a
 * skipped or interrupted tour can be resumed from Help. `onDrawer` opens the menu drawer on a phone for the steps that
 * point into the sidebar.
 *
 * It opens on its own once, the first time the person is on the normal menu: not while `hold` (setup is still the next
 * step) and not while a window is open. A reload in the middle of it offers to continue at the saved step.
 */
export function TourProvider({
  navIds,
  mobile,
  onDrawer,
  onActive,
  hold = false,
  children,
}: {
  /** The sidebar entries this user has (a role-limited or switched-off page is not in the tour either). */
  navIds: ReadonlySet<string>;
  mobile: boolean;
  onDrawer?: (open: boolean) => void;
  /** Told when the tour opens or closes (the drawer lets go of its focus trap while it runs). */
  onActive?: (active: boolean) => void;
  /**
   * Do not open the first-login tour (or the offer to continue it) yet: setup is still the next step, or the screen is
   * a setup page. The tour opens, and is recorded as started, on the first normal screen.
   */
  hold?: boolean;
  children?: ReactNode;
}) {
  const me = useMe();
  const nav = useNavigate();
  const save = useSetTour();
  const role = tourRoleOf(me.data);
  const hasTour = !!me.data?.user.tour && !!role;
  const workstations = useWorkstations({ enabled: hasTour && role !== 'platform' });
  const noWorkstation =
    role !== 'platform' && workstations.isSuccess && !workstations.data.some((w) => w.status === 'active');
  const navKey = [...navIds].sort().join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: navKey is navIds by value
  const steps = useMemo(() => (role ? tourSteps(role, navIds) : []), [role, navKey]);
  const total = steps.length;
  /** Steps that cannot be shown now (the hidden video): they keep their place in the list but are always skipped. */
  const unavailable = useMemo(() => new Set(steps.filter(stepUnavailable).map((s) => s.id)), [steps]);
  /** The first step at or after `i` that can be shown, or -1 (the list never changes, so saved steps stay valid). */
  const shownFrom = (i: number): number => {
    for (let j = Math.max(i, 0); j < total; j++) if (!unavailable.has((steps[j] as TourStep).id)) return j;
    return -1;
  };
  const [active, setActive] = useState(false);
  const [index, setIndex] = useState(0);
  /** Steps whose element is not on the page (a feature this server does not have): skipped, and not counted. */
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set(unavailable));
  /** The way the tour last moved, so a skipped step is passed in the same direction. */
  const direction = useRef<1 | -1>(1);
  const auto = useRef(false);
  const saved = me.data?.user.tour;
  const userId = me.data?.user.id;
  /** The offer to continue after a reload: not due, waiting for a clear screen, or on screen. */
  const [offer, setOffer] = useState<'none' | 'pending' | 'shown'>('none');
  const offerDecided = useRef(false);

  const persist = useCallback(
    (status: 'in_progress' | 'completed' | 'dismissed', step: number) => save.mutate({ status, step }),
    [save],
  );

  // Once per load, when the saved state arrives: was the tour running in this tab before a reload? Then offer to
  // continue it. A marker left over from a tour that has ended since, or from another user, is dropped.
  // biome-ignore lint/correctness/useExhaustiveDependencies: decided once, when the saved state and user arrive
  useEffect(() => {
    if (offerDecided.current || !saved || !userId) return;
    offerDecided.current = true;
    const marker = readRunning();
    if (marker === null) return;
    if (marker === userId && saved.status === 'in_progress' && !active) setOffer('pending');
    else clearRunning();
  }, [saved, userId]);

  // The tour (or the offer) waits while the screen is not the normal menu: held, or a window is open.
  const waitingForAuto = !auto.current && saved?.status === 'new';
  const windowOpen = useAnyWindowOpen(!active && (waitingForAuto || offer === 'pending'));
  const clear = !hold && !windowOpen && !!saved && total > 0;

  // First visit only: open it once, on a clear screen that stayed clear for a moment. It is recorded as started at
  // once, so a later login (after the tab was closed mid-tour, say) does not show it again; an unfinished tour is
  // resumed from Help, or continued after a reload of this tab.
  // biome-ignore lint/correctness/useExhaustiveDependencies: persist is a new function every render; re-arm on the gate only
  useEffect(() => {
    if (auto.current || active || !clear || saved?.status !== 'new') return;
    const timer = setTimeout(() => {
      if (anyWindowOpen()) return; // the window watcher takes over and re-arms this once it closes
      const first = shownFrom(0);
      if (first < 0) return;
      auto.current = true;
      setMissing(new Set(unavailable));
      direction.current = 1;
      setIndex(first);
      setActive(true);
      persist('in_progress', first);
    }, TOUR_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [clear, active, saved?.status]);

  // The continue offer waits for the same clear screen.
  useEffect(() => {
    if (offer !== 'pending' || active || !clear) return;
    const timer = setTimeout(() => {
      if (!anyWindowOpen()) setOffer('shown');
    }, TOUR_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [offer, active, clear]);

  // While the tour runs, this tab remembers it, so a reload can offer to continue. Never cleared on unmount.
  useEffect(() => {
    if (active && userId) markRunning(userId);
  }, [active, userId]);

  const step = steps[Math.min(index, total - 1)];
  useEffect(() => {
    onActive?.(active);
    if (!active) onDrawer?.(false);
  }, [active, onActive, onDrawer]);
  useEffect(() => {
    if (active && mobile) onDrawer?.(!!step?.drawer);
  }, [active, mobile, step, onDrawer]);

  const { box, found } = useTargetBox(step?.target, active);

  const go = (to: number) => {
    setIndex(to);
    persist('in_progress', to);
  };
  const close = (status: 'completed' | 'dismissed', at: number) => {
    setActive(false);
    clearRunning();
    persist(status, at);
  };
  /** The next step from `from` in direction `d` that is not skipped, or -1. */
  const nextFrom = (from: number, d: 1 | -1, skip: ReadonlySet<string> = missing): number => {
    for (let j = from + d; j >= 0 && j < total; j += d) if (!skip.has((steps[j] as TourStep).id)) return j;
    return -1;
  };

  // A step whose element does not turn up within the grace period is skipped, in the direction the tour was moving.
  // The skipped set only grows, so this cannot loop; the step counter leaves skipped steps out.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-armed per step and per found state only
  useEffect(() => {
    if (!active || !step?.target || found || missing.has(step.id)) return;
    const timer = setTimeout(() => {
      const skip = new Set(missing).add(step.id);
      setMissing(skip);
      let to = nextFrom(index, direction.current, skip);
      if (to < 0 && direction.current === -1) {
        direction.current = 1;
        to = nextFrom(index, 1, skip);
      }
      if (to < 0) close('completed', index);
      else go(to);
    }, TOUR_TARGET_GRACE_MS);
    return () => clearTimeout(timer);
  }, [active, step?.id, step?.target, found, index, missing]);

  const at = Math.min(index, total - 1);
  const shownIndex = steps.slice(0, at).filter((s) => !missing.has(s.id)).length;
  const shownTotal = steps.filter((s) => !missing.has(s.id)).length;
  const nextIndex = nextFrom(at, 1);
  const backIndex = nextFrom(at, -1);

  /** Where a resumed tour opens: the saved step, or the first shown one after it. */
  const resumeAt = shownFrom(Math.min(saved?.step ?? 0, total - 1));
  const resume = () => {
    if (resumeAt < 0) return;
    setOffer('none');
    setMissing(new Set(unavailable));
    direction.current = 1;
    setIndex(resumeAt);
    setActive(true);
    persist('in_progress', resumeAt);
  };
  /** The step counter as the card shows it: steps that cannot be shown are left out. */
  const countedBefore = (i: number) => steps.slice(0, i).filter((s) => !unavailable.has(s.id)).length;
  const countedTotal = total - unavailable.size;

  const api: TourApi = {
    available: hasTour,
    active,
    offering: offer !== 'none' && total > 0,
    status: saved?.status ?? 'completed',
    step: resumeAt < 0 ? 0 : countedBefore(resumeAt),
    total: countedTotal,
    start: () => {
      const first = shownFrom(0);
      if (first < 0) return;
      setOffer('none');
      setMissing(new Set(unavailable));
      direction.current = 1;
      setIndex(first);
      setActive(true);
      persist('in_progress', first);
    },
    resume,
  };

  return (
    <TourContext.Provider value={api}>
      {children}
      {offer === 'shown' && resumeAt >= 0 && (
        <RadixDialog.Root open>
          <RadixDialog.Portal>
            <RadixDialog.Overlay
              data-testid="tour-continue-backdrop"
              className="fixed inset-0 z-80 bg-overlay"
            />
            <ContinueOffer
              step={countedBefore(resumeAt) + 1}
              total={countedTotal}
              onContinue={resume}
              onStop={() => {
                setOffer('none');
                clearRunning();
                persist('dismissed', saved?.step ?? 0);
              }}
            />
          </RadixDialog.Portal>
        </RadixDialog.Root>
      )}
      {step && (
        <RadixDialog.Root open={active}>
          <RadixDialog.Portal>
            <RadixDialog.Overlay
              data-testid="tour-backdrop"
              className={`fixed inset-0 z-80 ${found && box ? '' : 'bg-overlay'}`}
            />
            {found && box && (
              <div
                aria-hidden="true"
                data-testid="tour-spotlight"
                className="pointer-events-none fixed z-80 rounded-[12px] transition-[left,top,width,height] duration-200 ease-out motion-reduce:transition-none"
                style={{
                  left: box.left - PAD,
                  top: box.top - PAD,
                  width: box.width + PAD * 2,
                  height: box.height + PAD * 2,
                  boxShadow: '0 0 0 3px var(--accent), 0 0 0 100vmax var(--overlay)',
                }}
              />
            )}
            <Card
              step={step}
              index={shownIndex}
              total={shownTotal}
              last={nextIndex < 0}
              hasBack={backIndex >= 0}
              box={box}
              found={found}
              offer={noWorkstation}
              onNext={() => {
                direction.current = 1;
                if (nextIndex < 0) close('completed', at);
                else go(nextIndex);
              }}
              onBack={() => {
                if (backIndex < 0) return;
                direction.current = -1;
                go(backIndex);
              }}
              onSkip={() => close('dismissed', index)}
              onOffer={() => {
                close('completed', total - 1);
                nav(WORKSTATION_OFFER.to);
              }}
              onRead={() => close('dismissed', index)}
            />
          </RadixDialog.Portal>
        </RadixDialog.Root>
      )}
    </TourContext.Provider>
  );
}
