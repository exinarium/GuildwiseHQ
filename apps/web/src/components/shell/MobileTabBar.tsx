import { DEFAULT_CEO_NAME, withCeoName } from '@aom/shared';
import {
  FolderKanban,
  FolderPlus,
  House,
  Inbox,
  type LucideIcon,
  MessageSquare,
  MessagesSquare,
  Plus,
  Sparkles,
  SquarePen,
  Users,
} from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { isTurnInFlight, turnInFlightText, useCeoStatus, useStartCeoChat } from '../../api/queries/ceo.ts';
import { useChats, useUnreadChatTotal } from '../../api/queries/chats.ts';
import { ceoChatPath } from '../../lib/openCeoChat.ts';
import { useCeoName } from '../ceo/useCeoName.ts';
import { useActiveOrgRole } from '../../lib/orgRole.ts';
import { useKeyboardOpen } from '../../lib/viewport.ts';
import { NEW_PROJECT_PATH } from '../home/words.ts';
import { BottomSheet } from '../ui/BottomSheet.tsx';
import { cx } from '../ui/cx.ts';
import type { DeskCounts } from './Sidebar.tsx';

const tabClass = (active: boolean) =>
  cx(
    'relative flex h-full min-w-0 flex-col items-center justify-center gap-0.5 px-1 text-[11px] font-medium leading-none transition-colors',
    active ? 'text-brand-text' : 'text-muted',
  );

/** The unread chat total on the Chats tab and the desktop Chat button. */
export function UnreadBadge({
  count,
  testId,
  className,
}: {
  count: number;
  testId: string;
  className?: string;
}) {
  if (count <= 0) return null;
  return (
    <span
      data-testid={testId}
      role="img"
      aria-label={`${count > 99 ? '99+' : count} unread`}
      className={cx(
        'tnum absolute -top-1.5 left-full -ml-2.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-brand px-1 text-xs font-semibold text-white',
        className,
      )}
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

function Badge({ counts }: { counts: DeskCounts }) {
  if (counts.open <= 0) return null;
  return (
    <span
      data-testid="tab-desk-badge"
      title={`${counts.open} waiting on you`}
      className={cx(
        'tnum absolute -top-1.5 left-full -ml-2.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-xs font-semibold',
        counts.open > 0 ? 'bg-danger-solid text-white' : 'bg-accent text-accent-fg',
      )}
    >
      {counts.open > 99 ? '99+' : counts.open}
    </span>
  );
}

/** A tab of the phone's bar. */
function Tab({
  to,
  active,
  testId,
  icon: Icon,
  label,
  children,
}: {
  to: string;
  active: boolean;
  testId: string;
  icon: LucideIcon;
  label: string;
  children?: React.ReactNode;
}) {
  return (
    <li className="contents">
      <Link
        to={to}
        aria-current={active ? 'page' : undefined}
        data-testid={testId}
        className={tabClass(active)}
      >
        <span className="relative">
          <Icon aria-hidden="true" className="size-6" strokeWidth={active ? 2.25 : 1.75} />
          {children}
        </span>
        {label}
      </Link>
    </li>
  );
}

const chooserRow =
  'flex min-h-14 w-full items-center gap-3 rounded-card border border-line px-4 py-3 text-left hover:bg-sunken disabled:opacity-60';

function ChooserText({ title, sub }: { title: string; sub: string }) {
  return (
    <span>
      <span className="block text-base font-medium text-fg">{title}</span>
      <span className="block text-sm text-muted">{sub}</span>
    </span>
  );
}

/**
 * The phone's navigation: Home, Projects, Ada (the Owner's CEO chat; Chats for everyone else), Desk and Team in a
 * rounded bar, and the lime plus button that opens "Start something". The last child of the phone app frame
 * (AppShell), under the scrolling content, so it never moves with the page. Safe-area aware; `--app-bottom-inset`
 * (index.css) is its height for fixed elements.
 */
export function MobileTabBar({
  counts,
  intake,
  chatsOpen,
  menuOpen = false,
  canCreateProject = false,
  onChats,
}: {
  counts: DeskCounts;
  /** The card option of the plus sheet: the intake page for managers, a new card for everyone else. */
  intake: { to: string; label: string };
  chatsOpen: boolean;
  /** The full-screen menu is open: no tab is highlighted. */
  menuOpen?: boolean;
  /** Owner or Admin: the plus sheet offers New project. */
  canCreateProject?: boolean;
  onChats: () => void;
}) {
  const { pathname } = useLocation();
  const nav = useNavigate();
  const owner = useActiveOrgRole() === 'owner';
  const ceoStatus = useCeoStatus(owner);
  const newCeoChat = useStartCeoChat();
  const chats = useChats();
  const [chooser, setChooser] = useState(false);
  const cs = ceoStatus.data;
  // The configured name for the tab, also while the CEO is paused (the tab is still shown then).
  const ceoLabel = useCeoName();
  /** The CEO's name when the Owner has an active CEO: Ada opens its chat and the sheet offers a new chat with it. */
  const ceoName =
    owner && cs?.hired && cs.agent && cs.state !== 'disabled' && cs.state !== 'none' ? cs.agent.name : null;
  const ceoId = ceoName ? cs?.agent?.id : undefined;
  const adaUnread = ceoId
    ? (chats.data ?? [])
        .filter((c) => !c.archived && c.agentId === ceoId)
        .reduce((n, c) => n + (c.unreadCount ?? 0), 0)
    : 0;
  const adaWorking = !!ceoName && !!cs?.running;
  /** Intake is only there with integrations on; otherwise the option writes a card. */
  const isIntake = intake.to.startsWith('/intake');
  const unreadChats = useUnreadChatTotal();
  const keyboard = useKeyboardOpen();
  const overlay = chatsOpen || menuOpen;
  const on = (test: boolean) => !overlay && test;
  const homeActive = on(pathname === '/');
  const projectsActive = on(
    pathname.startsWith('/projects') || pathname.startsWith('/p/') || pathname.startsWith('/cards/'),
  );
  const adaActive = on(pathname.startsWith('/ceo-chat') || pathname === '/org/ceo');
  const deskActive = on(pathname === '/desk' || pathname.startsWith('/desk/'));
  const teamActive = on(
    pathname === '/team' || pathname === '/agents' || pathname.startsWith('/agents/') || pathname === '/hr',
  );
  if (keyboard) return null;
  return (
    <nav
      aria-label="Primary"
      data-testid="mobile-tabbar"
      className="relative z-40 shrink-0 border-t border-line bg-canvas/95 pb-(--safe-bottom) pl-(--safe-left) pr-(--safe-right) backdrop-blur md:hidden"
    >
      {/* 3.5rem high, as --app-tabbar-h (index.css) promises */}
      <div className="flex h-14 items-center gap-2 px-2 py-1">
        <ul className="grid h-12 min-w-0 flex-1 grid-cols-5 items-stretch rounded-full border border-line bg-surface shadow-sm">
          <Tab to="/" active={homeActive} testId="tab-home" icon={House} label="Home" />
          <Tab
            to="/projects"
            active={projectsActive}
            testId="tab-projects"
            icon={FolderKanban}
            label="Projects"
          />
          {owner ? (
            <Tab
              to={ceoName ? '/ceo-chat' : '/org/ceo'}
              active={adaActive}
              testId="tab-ada"
              icon={Sparkles}
              label={withCeoName('Ada', ceoLabel)}
            >
              <UnreadBadge count={adaUnread} testId="tab-ada-badge" />
              {adaWorking && adaUnread <= 0 && (
                <span
                  role="img"
                  aria-label={withCeoName('Ada is working', ceoLabel)}
                  data-testid="tab-ada-working"
                  className="absolute -top-1 left-full -ml-2 size-2.5 animate-pulse-soft rounded-full bg-accent ring-2 ring-surface"
                />
              )}
            </Tab>
          ) : (
            <li className="contents">
              <button
                type="button"
                onClick={onChats}
                aria-haspopup="dialog"
                aria-expanded={chatsOpen}
                data-testid="tab-chats"
                className={tabClass(chatsOpen)}
              >
                <span className="relative">
                  <MessageSquare
                    aria-hidden="true"
                    className="size-6"
                    strokeWidth={chatsOpen ? 2.25 : 1.75}
                  />
                  <UnreadBadge count={unreadChats} testId="tab-chats-badge" />
                </span>
                Chats
              </button>
            </li>
          )}
          <Tab to="/desk" active={deskActive} testId="tab-desk" icon={Inbox} label="Desk">
            <Badge counts={counts} />
          </Tab>
          <Tab to="/team" active={teamActive} testId="tab-team" icon={Users} label="Team" />
        </ul>
        <button
          type="button"
          onClick={() => setChooser(true)}
          aria-haspopup="dialog"
          aria-expanded={chooser}
          aria-label="Start something"
          data-testid="tab-new"
          className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-accent text-accent-fg shadow-md hover:brightness-95"
        >
          <Plus aria-hidden="true" className="size-6" strokeWidth={2.5} />
        </button>
      </div>
      <BottomSheet open={chooser} onOpenChange={setChooser} title="Start something" testId="new-chooser">
        <ul className="flex flex-col gap-2 pb-2">
          {canCreateProject && (
            <li>
              <Link
                to={NEW_PROJECT_PATH}
                onClick={() => setChooser(false)}
                data-testid="chooser-new-project"
                className={chooserRow}
              >
                <FolderPlus aria-hidden="true" className="size-5 shrink-0 text-muted" />
                <ChooserText title="New project" sub="Start a project with its own board and team." />
              </Link>
            </li>
          )}
          <li>
            <Link
              to={intake.to}
              onClick={() => setChooser(false)}
              data-testid="chooser-intake"
              className={chooserRow}
            >
              <SquarePen aria-hidden="true" className="size-5 shrink-0 text-muted" />
              <ChooserText
                title={isIntake ? 'Intake' : 'New card'}
                sub={
                  isIntake
                    ? 'Describe the work and let the team plan it.'
                    : 'Write up a piece of work for the team.'
                }
              />
            </Link>
          </li>
          {ceoName && (
            <li>
              <button
                type="button"
                disabled={newCeoChat.isPending}
                data-testid="chooser-ceo-chat"
                onClick={() =>
                  newCeoChat.mutate(undefined, {
                    onSuccess: (r) => {
                      setChooser(false);
                      nav(ceoChatPath(r.threadId));
                    },
                  })
                }
                className={chooserRow}
              >
                <MessagesSquare aria-hidden="true" className="size-5 shrink-0 text-muted" />
                <ChooserText title={`New chat with ${ceoName}`} sub={`Ask or tell ${ceoName} something.`} />
              </button>
            </li>
          )}
          <li>
            <button
              type="button"
              data-testid="chooser-chat"
              onClick={() => {
                setChooser(false);
                onChats();
              }}
              className={chooserRow}
            >
              <MessageSquare aria-hidden="true" className="size-5 shrink-0 text-muted" />
              <ChooserText title="Chat with an agent" sub="Open your chats with the team." />
            </button>
          </li>
          {newCeoChat.error && (
            <li role="alert" className="px-1 text-sm text-danger" data-testid="chooser-error">
              {isTurnInFlight(newCeoChat.error)
                ? turnInFlightText(ceoName ?? DEFAULT_CEO_NAME)
                : 'Could not start a chat. Try again.'}
            </li>
          )}
        </ul>
      </BottomSheet>
    </nav>
  );
}
