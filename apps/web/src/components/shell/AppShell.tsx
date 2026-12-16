import { ORG_ROLE_LABEL } from '@aom/shared';
import * as RadixDialog from '@radix-ui/react-dialog';
import * as Tooltip from '@radix-ui/react-tooltip';
import { ChevronLeft, CircleHelp, Menu, MessageSquare, Search, Wrench, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { matchPath, Outlet, useLocation, useNavigate } from 'react-router';
import { useLogout, useMe } from '../../api/queries/auth.ts';
import { useCard } from '../../api/queries/cards.ts';
import { useCeoStatus } from '../../api/queries/ceo.ts';
import { useUnreadChatTotal } from '../../api/queries/chats.ts';
import { useDesk } from '../../api/queries/desk.ts';
import { useRelayOfflineNotice } from '../../api/queries/relay.ts';
import { BRAND } from '../../brand.ts';
import { useContact } from '../../extension/contact.tsx';
import { ext } from '../../extension/index.ts';
import { canUseIntake } from '../../lib/intake.ts';
import { setAppBadge } from '../../lib/pwa.ts';
import { useGlobalShortcuts } from '../../lib/shortcuts.ts';
import { useOrgTerms } from '../../lib/terms.ts';
import { useIsDesktop, useIsTabletUp } from '../../lib/useMediaQuery.ts';
import { useKeyboardOpen, useViewportSync } from '../../lib/viewport.ts';
import { AgentFacesSync } from '../AgentFacesSync.tsx';
import { ChatDrawer } from '../ChatDrawer.tsx';
import { AskCeoButton } from '../ceo/AskCeoButton.tsx';
import { AskDevOpsProvider, useAskDevOps } from '../devops/AskDevOps.tsx';
import { PageHelpPanel } from '../help/PageHelpPanel.tsx';
import { CommandPalette } from '../palette/CommandPalette.tsx';
import { ShortcutsDialog } from '../palette/ShortcutsDialog.tsx';
import { PushPrompt } from '../push/PushPrompt.tsx';
import { SetupChecklistProvider } from '../setup/SetupChecklist.tsx';
import { TourProvider } from '../tour/Tour.tsx';
import { useTour } from '../tour/TourContext.tsx';
import { cx } from '../ui/cx.ts';
import { WhatsNewHost } from '../whatsnew/WhatsNew.tsx';
import { Breadcrumbs, crumbsFor } from './Breadcrumbs.tsx';
import { MobileTabBar, UnreadBadge } from './MobileTabBar.tsx';
import { OrgBanner } from './OrgBanner.tsx';
import { OrgSwitcher } from './OrgSwitcher.tsx';
import { CollapseButton, SidebarBody } from './Sidebar.tsx';
import { useCurrentProject } from './useCurrentProject.ts';
import { useNav } from './useNav.ts';

const SIDEBAR_KEY = `${BRAND.storagePrefix}-sidebar`;
const readCollapsed = (): boolean => {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === 'collapsed';
  } catch {
    return false;
  }
};

function LiveIndicator({ live, compact = false }: { live: string; compact?: boolean }) {
  const open = live === 'open';
  return (
    <span
      className="inline-flex items-center gap-1.5 text-sm text-muted"
      title={`Live updates: ${live}`}
      data-testid="live-indicator"
      data-state={live}
    >
      <span
        aria-hidden="true"
        className={cx('size-2 rounded-full', open ? 'animate-pulse-soft bg-success-fill' : 'bg-warning-fill')}
      />
      <span className={compact ? 'sr-only' : undefined}>{open ? 'Live' : 'Reconnecting'}</span>
    </span>
  );
}

/** Where "back" goes on a phone: the parent crumb, or the list a detail page belongs to. Null on top-level pages. */
export function backTargetFor(
  pathname: string,
  crumbs: Array<{ label: string; to?: string }>,
): string | null {
  const parent = crumbs.length > 1 ? crumbs.at(-2)?.to : undefined;
  if (parent) return parent;
  if (pathname.startsWith('/chat/') || pathname.startsWith('/ceo-chat')) return '/desk';
  if (pathname.startsWith('/intake/')) return '/intake';
  if (pathname.startsWith('/help/')) return '/help';
  if (pathname === '/settings/org' || pathname === '/settings/vaults' || pathname === '/settings/tools')
    return '/settings';
  if (pathname.startsWith('/interests/')) return '/interests';
  if (pathname.startsWith('/workstations/')) return '/workstations';
  return null;
}

/** The extension's providers (the hosted build's Contact us dialog), or nothing. */
function AppProviders({ children }: { children: ReactNode }) {
  return ext.AppProviders ? <ext.AppProviders>{children}</ext.AppProviders> : <>{children}</>;
}

/** The signed-in application frame: dark sidebar (rail on tablets, drawer on phones), top bar, `main`. */
export function AppShell({ name, live }: { name: string; live: string }) {
  return (
    <AppProviders>
      <AskDevOpsProvider>
        <Shell name={name} live={live} />
      </AskDevOpsProvider>
    </AppProviders>
  );
}

function Shell({ name, live }: { name: string; live: string }) {
  const contact = useContact();
  const askDevOps = useAskDevOps();
  const me = useMe();
  const logout = useLogout();
  const desk = useDesk();
  const { project, projects } = useCurrentProject();
  const isDesktop = useIsDesktop();
  const isTabletUp = useIsTabletUp();
  const { pathname, search } = useLocation();
  const [pref, setPref] = useState(readCollapsed);
  const [drawer, setDrawer] = useState(false);
  const [chat, setChat] = useState(false);
  const unreadChats = useUnreadChatTotal();
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [pageHelp, setPageHelp] = useState(false);
  const [tourOn, setTourOn] = useState(false);
  const navigate = useNavigate();
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  const scroller = useRef<HTMLDivElement>(null);
  const keyboard = useKeyboardOpen();
  const savedScroll = useRef<number | null>(null);
  useViewportSync(!isTabletUp);

  const org = me.data?.activeOrg ?? null;
  const counts = {
    open: desk.data?.counts.open ?? 0,
    blocking: desk.data?.counts.blocking ?? 0,
  };
  // The holds waiting for approval on the user's computers: counted by the health line (unknown while the desk loads).
  const holds = desk.data?.counts.workstationHolds;
  const relayOffline = useRelayOfflineNotice(org);
  const terms = useOrgTerms();
  const { sections, footer, moved, canManage } = useNav();
  const owner = org?.role === 'owner';
  const ceoStatus = useCeoStatus(owner);
  const cs = ceoStatus.data;
  const ceoLive = owner && !!cs?.hired && !!cs.agent && cs.state !== 'disabled' && cs.state !== 'none';
  const ada = owner ? { to: ceoLive ? '/ceo-chat' : '/org/ceo' } : undefined;
  const intakeOn = canUseIntake(org);
  const intake = intakeOn
    ? { to: '/intake', label: 'Intake' }
    : { to: project ? `/cards/new?project=${project.key}` : '/cards/new', label: 'New' };
  const roleLabel = org ? ORG_ROLE_LABEL[org.role] : 'Member';
  const orgSlot = me.data ? <OrgSwitcher me={me.data} collapsed={false} /> : null;
  const orgSlotCollapsed = me.data ? <OrgSwitcher me={me.data} collapsed /> : null;
  const collapsed = isTabletUp && (!isDesktop || pref);
  const user = {
    id: me.data?.user.id,
    name,
    email: me.data?.user.email ?? '',
    roleLabel,
    avatar: me.data?.user.avatar ?? null,
  };
  const signOut = () => logout.mutate();

  // biome-ignore lint/correctness/useExhaustiveDependencies: route changes only
  useEffect(() => {
    setDrawer(false);
    if (first.current) {
      first.current = false;
      return;
    }
    if (scroller.current) scroller.current.scrollTop = 0;
    if (!window.location.hash) {
      window.scrollTo?.(0, 0);
      main.current?.focus({ preventScroll: true });
    }
  }, [pathname]);
  useEffect(() => {
    if (isTabletUp) setDrawer(false);
  }, [isTabletUp]);
  // On a phone the shell is a frame fixed to the visible viewport: the page itself never scrolls (index.css).
  useEffect(() => {
    if (isTabletUp) return;
    const root = document.documentElement;
    root.dataset.appFrame = '';
    return () => {
      delete root.dataset.appFrame;
    };
  }, [isTabletUp]);
  // Publish the height of the scrolling area so conversation pages can fill it (--app-content-h).
  useEffect(() => {
    const el = scroller.current;
    if (isTabletUp || !el) return;
    const publish = () => el.style.setProperty('--app-content-h', `${el.clientHeight}px`);
    publish();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isTabletUp]);
  // Pages above a conversation fold away while typing; put the scroll position back once the keyboard closes.
  useEffect(() => {
    const el = scroller.current;
    if (isTabletUp || !el) return;
    const onIn = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      // Only pages that fold content away while typing need their scroll position put back afterwards.
      if (t && el.contains(t) && !document.documentElement.dataset.kbd && el.querySelector('.kbd-hide'))
        savedScroll.current = el.scrollTop;
    };
    document.addEventListener('focusin', onIn);
    return () => document.removeEventListener('focusin', onIn);
  }, [isTabletUp]);
  useEffect(() => {
    if (keyboard || savedScroll.current === null) return;
    if (scroller.current) scroller.current.scrollTop = savedScroll.current;
    savedScroll.current = null;
  }, [keyboard]);

  const toggle = () => {
    const next = !pref;
    setPref(next);
    try {
      localStorage.setItem(SIDEBAR_KEY, next ? 'collapsed' : 'expanded');
    } catch {
      /* storage blocked: the toggle still works for this page */
    }
  };

  useGlobalShortcuts({
    palette: () => setPalette((o) => !o),
    help: () => setHelp(true),
    newCard: () => navigate(project ? `/cards/new?project=${project.key}` : '/cards/new'),
    search: () => {
      const box = document.querySelector<HTMLInputElement>('main input[type="search"]');
      if (box) {
        box.focus();
        box.select();
      } else setPalette(true);
    },
    go: (page) =>
      navigate(
        {
          board: project ? `/p/${project.key}/board` : '/projects',
          desk: '/desk',
          agents: '/agents',
          projects: '/projects',
          workstations: '/workstations',
          interests: '/interests',
        }[page],
      ),
  });

  // The number on the home-screen icon follows the open desk items (where the browser supports it).
  const deskOpen = counts.open;
  useEffect(() => {
    if (desk.data) setAppBadge(deskOpen);
  }, [desk.data, deskOpen]);

  // The tour lights up the entries on screen (the main menu, the health line and Settings).
  const navIds = new Set([...[...sections.flatMap((s) => s.items), ...footer].map((e) => e.id), 'health']);
  const cardParam = matchPath('/cards/:ref', pathname)?.params.ref;
  const shownCard = useCard(cardParam && cardParam !== 'new' ? cardParam : undefined);
  const shownCardRef = shownCard.data?.card;
  const crumbs = crumbsFor(pathname, search, projects, shownCardRef, terms);
  const pageName = crumbs.at(-1)?.label ?? BRAND.name;
  const backTo = backTargetFor(pathname, crumbs);

  return (
    <SetupChecklistProvider>
      <TourProvider navIds={navIds} mobile={!isTabletUp} onDrawer={setDrawer} onActive={setTourOn}>
        <Tooltip.Provider delayDuration={300} skipDelayDuration={100}>
          <a
            href="#main"
            className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-90 focus:rounded-control focus:bg-brand focus:px-4 focus:py-2 focus:text-brand-fg"
          >
            Skip to content
          </a>
          <div
            data-testid={isTabletUp ? undefined : 'app-frame'}
            className={cx(
              isTabletUp
                ? 'min-h-dvh md:grid md:grid-cols-[var(--sidebar-w)_1fr] md:transition-[grid-template-columns] md:duration-200'
                : 'fixed inset-x-0 top-[var(--vv-top,0px)] flex h-[var(--vvh,100dvh)] flex-col overflow-hidden',
            )}
            style={{
              ['--sidebar-w' as string]: isTabletUp
                ? collapsed
                  ? 'calc(4rem + var(--safe-left))'
                  : 'calc(16rem + var(--safe-left))'
                : '0px',
            }}
          >
            {isTabletUp && (
              <aside
                data-testid="tablet-sidebar"
                className="sticky top-0 z-30 h-dvh overflow-hidden bg-side pt-(--safe-top) pl-(--safe-left)"
              >
                <SidebarBody
                  sections={sections}
                  footer={footer}
                  collapsed={collapsed}
                  counts={counts}
                  holds={holds}
                  project={project}
                  canCreateProject={canManage}
                  user={user}
                  onSignOut={signOut}
                  onSearch={() => setPalette(true)}
                  orgSlot={collapsed ? orgSlotCollapsed : orgSlot}
                  headerSlot={
                    isDesktop && !collapsed ? (
                      <CollapseButton collapsed={false} onToggle={toggle} />
                    ) : undefined
                  }
                />
              </aside>
            )}

            <div className={cx('flex min-w-0 flex-col', isTabletUp ? 'min-h-dvh' : 'min-h-0 flex-1')}>
              {isTabletUp ? (
                <header
                  data-testid="tablet-header"
                  className="sticky top-0 z-20 flex min-h-14 items-center justify-between gap-4 border-b border-line bg-canvas/85 px-6 pt-(--safe-top) pr-[calc(1.5rem+var(--safe-right))] backdrop-blur lg:px-8 lg:pr-[calc(2rem+var(--safe-right))]"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    {isDesktop && collapsed && <CollapseButtonLight onToggle={toggle} />}
                    <Breadcrumbs projects={projects} card={shownCardRef} />
                  </div>
                  <div className="flex shrink-0 items-center gap-4">
                    <LiveIndicator live={live} />
                    <button
                      type="button"
                      onClick={() => setPalette(true)}
                      aria-label="Search and jump to (Ctrl K)"
                      data-testid="palette-button"
                      data-tour="palette"
                      className="inline-flex h-9 items-center gap-2 rounded-control border border-control bg-surface px-3 text-sm text-muted hover:bg-sunken"
                    >
                      <Search aria-hidden="true" className="size-4" />
                      <span className="hidden xl:inline">Search</span>
                      <kbd className="hidden rounded-[6px] border border-control bg-sunken px-1.5 font-mono text-xs text-subtle lg:inline">
                        Ctrl K
                      </kbd>
                    </button>
                    <PageHelpButton onClick={() => setPageHelp(true)} />
                    {
                      <button
                        type="button"
                        onClick={() => askDevOps()}
                        aria-label={terms.askDevOps}
                        data-testid="ask-devops-button"
                        data-tour="ask-devops"
                        className="inline-flex h-9 items-center gap-2 rounded-control border border-control bg-surface px-3 text-sm font-medium text-fg hover:bg-sunken"
                      >
                        <Wrench aria-hidden="true" className="size-4" />
                        <span className="hidden xl:inline">{terms.askDevOps}</span>
                      </button>
                    }
                    <AskCeoButton />
                    <button
                      type="button"
                      onClick={() => setChat(true)}
                      aria-label="Chat with an agent"
                      className="inline-flex h-9 items-center gap-2 rounded-control border border-control bg-surface px-3 text-sm font-medium text-fg hover:bg-sunken"
                    >
                      <span className="relative inline-flex">
                        <MessageSquare aria-hidden="true" className="size-4" />
                        <UnreadBadge count={unreadChats} testId="chat-button-badge" className="-ml-2" />
                      </span>
                      Chat
                    </button>
                  </div>
                </header>
              ) : (
                <header
                  data-testid="mobile-topbar"
                  className="z-20 flex min-h-14 shrink-0 items-center gap-1 border-b border-line bg-canvas/90 pt-(--safe-top) pr-[max(0.5rem,var(--safe-right))] pl-[max(0.5rem,var(--safe-left))] backdrop-blur"
                >
                  {backTo ? (
                    <button
                      type="button"
                      onClick={() => navigate(backTo)}
                      aria-label="Back"
                      data-testid="mobile-back"
                      className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-fg hover:bg-sunken"
                    >
                      <ChevronLeft aria-hidden="true" className="size-6" />
                    </button>
                  ) : (
                    <span aria-hidden="true" className="w-2 shrink-0" />
                  )}
                  <div className="min-w-0 flex-1 px-1">
                    <p className="truncate text-base font-semibold text-fg" data-testid="mobile-title">
                      {pageName}
                    </p>
                    {project && <p className="truncate text-xs text-subtle">{project.name}</p>}
                  </div>
                  <PageHelpButton onClick={() => setPageHelp(true)} mobile />
                  <span className="pr-1 pl-1">
                    <LiveIndicator live={live} compact />
                  </span>
                  <button
                    type="button"
                    onClick={() => setDrawer(true)}
                    aria-label="Menu"
                    aria-haspopup="dialog"
                    aria-expanded={drawer}
                    data-testid="mobile-menu"
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-fg hover:bg-sunken"
                  >
                    <Menu aria-hidden="true" className="size-6" />
                  </button>
                </header>
              )}
              <main
                id="main"
                ref={main}
                tabIndex={-1}
                className={cx(
                  'mx-auto w-full min-w-0 flex-1 outline-none',
                  !isTabletUp && 'relative flex min-h-0 flex-col',
                )}
              >
                {/* One stable tree on every width, so the routed page keeps its state when the width crosses 768px. */}
                <div
                  ref={scroller}
                  data-testid={isTabletUp ? undefined : 'app-scroll'}
                  className={cx(
                    isTabletUp
                      ? 'contents'
                      : 'min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain',
                  )}
                >
                  {me.data && <OrgBanner me={me.data} project={project} relayOffline={relayOffline} />}
                  <div
                    className={cx(
                      isTabletUp
                        ? 'px-4 py-5 pb-[calc(1.25rem+var(--app-bottom-inset,0px))] sm:px-6 sm:pr-[calc(1.5rem+var(--safe-right))] sm:py-6 sm:pb-[calc(1.5rem+var(--app-bottom-inset,0px))] lg:px-8 lg:pr-[calc(2rem+var(--safe-right))]'
                        : 'px-4 py-5 sm:px-6 sm:py-6',
                    )}
                  >
                    <Outlet />
                  </div>
                </div>
              </main>
              {!isTabletUp && (
                <MobileTabBar
                  counts={counts}
                  intake={intake}
                  chatsOpen={chat}
                  menuOpen={drawer}
                  canCreateProject={canManage}
                  onChats={() => {
                    setDrawer(false);
                    setChat(true);
                  }}
                />
              )}
            </div>
          </div>

          {!isTabletUp && (
            <RadixDialog.Root open={drawer} onOpenChange={setDrawer} modal={!tourOn}>
              <RadixDialog.Portal>
                <RadixDialog.Overlay className="fixed inset-0 z-40 animate-fade bg-overlay" />
                <RadixDialog.Content
                  aria-label="Main menu"
                  aria-describedby={undefined}
                  onInteractOutside={tourOn ? (e) => e.preventDefault() : undefined}
                  className="fixed inset-0 z-50 animate-fade bg-side pt-(--safe-top) pr-(--safe-right) pl-(--safe-left)"
                >
                  <RadixDialog.Title className="sr-only">Main menu</RadixDialog.Title>
                  <SidebarBody
                    flowing
                    sections={sections}
                    footer={footer}
                    counts={counts}
                    holds={holds}
                    project={project}
                    canCreateProject={canManage}
                    user={user}
                    onSignOut={signOut}
                    onNavigate={() => setDrawer(false)}
                    onSearch={() => setPalette(true)}
                    orgSlot={
                      me.data ? <OrgSwitcher me={me.data} onNavigate={() => setDrawer(false)} /> : null
                    }
                    headerSlot={
                      <RadixDialog.Close
                        aria-label="Close menu"
                        className="inline-flex size-10 items-center justify-center rounded-control text-side-fg hover:bg-side-hover hover:text-side-strong"
                      >
                        <X aria-hidden="true" className="size-5" />
                      </RadixDialog.Close>
                    }
                  />
                </RadixDialog.Content>
              </RadixDialog.Portal>
            </RadixDialog.Root>
          )}
          <AgentFacesSync />
          <CommandPalette
            open={palette}
            onOpenChange={setPalette}
            ctx={{
              sections,
              footer,
              moved,
              ...(ada ? { ada } : {}),
              canCreateProject: canManage,
              projects,
              projectKey: project?.key ?? null,
              onChat: () => setChat(true),
              onAskDevOps: () => askDevOps(),
              askDevOpsLabel: terms.askDevOps,
              onHelp: () => setHelp(true),
              ...(contact.available ? { onContact: () => contact.open() } : {}),
              onPageHelp: () => setPageHelp(true),
            }}
          />
          <PageHelpPanel open={pageHelp} onOpenChange={setPageHelp} />
          <WhatsNewHost />
          <PushPrompt />
          <ShortcutsDialog open={help} onOpenChange={setHelp} />
          <ChatDrawer open={chat} onOpenChange={setChat} {...(project ? { projectId: project.id } : {})} />
        </Tooltip.Provider>
      </TourProvider>
    </SetupChecklistProvider>
  );
}

function CollapseButtonLight({ onToggle }: { onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={false}
      aria-label="Expand menu"
      className="inline-flex size-9 items-center justify-center rounded-control text-muted hover:bg-sunken hover:text-fg"
    >
      <Menu aria-hidden="true" className="size-4" />
    </button>
  );
}

/** The "?" of the top bar: opens "What is on this page" for the page behind it. */
function PageHelpButton({ onClick, mobile = false }: { onClick: () => void; mobile?: boolean }) {
  const tour = useTour();
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="What is on this page"
      data-testid="page-help-button"
      data-tour="page-help"
      data-tour-active={tour.active || undefined}
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-control text-muted hover:bg-sunken hover:text-fg',
        mobile ? 'size-11 text-fg' : 'size-9 border border-control bg-surface',
      )}
    >
      <CircleHelp aria-hidden="true" className="size-5" />
    </button>
  );
}
