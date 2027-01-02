import { type ProjectDto, type UserAvatar as UserAvatarValue, withCeoName } from '@aom/shared';
import * as Tooltip from '@radix-ui/react-tooltip';
import { ChevronsLeft, ChevronsRight, LogOut, Plus, Search } from 'lucide-react';
import { Link, useLocation } from 'react-router';
import { useCeoName } from '../ceo/useCeoName.ts';
import { NEW_PROJECT_PATH } from '../home/words.ts';
import { Logo, LogoMark } from '../Logo.tsx';
import { cx } from '../ui/cx.ts';
import { HealthLine } from './HealthLine.tsx';
import { isActive, type NavEntry, type NavSection } from './nav-config.ts';
import { UserMenu } from './UserMenu.tsx';

export interface DeskCounts {
  open: number;
  blocking: number;
}

/** The counts the navigation shows: the Desk's. */
export type NavCounts = DeskCounts;

/** The count pill of a navigation link. Nothing when the count is 0. */
export function CountPill({
  count,
  tone,
  collapsed = false,
  testId,
  title,
}: {
  count: number;
  tone: 'accent' | 'danger';
  collapsed?: boolean;
  testId: string;
  title: string;
}) {
  if (count <= 0) return null;
  return (
    <span
      data-testid={testId}
      title={title}
      className={cx(
        'tnum inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-xs font-semibold',
        tone === 'danger' ? 'bg-danger-solid text-white' : 'bg-accent text-accent-fg',
        collapsed && 'absolute -top-1.5 -right-1.5 h-[18px] min-w-[18px] px-1 text-xs',
      )}
    >
      {count}
    </span>
  );
}

function DeskPill({ counts, collapsed }: { counts: DeskCounts; collapsed: boolean }) {
  return (
    <CountPill
      count={counts.open}
      tone={counts.open > 0 ? 'danger' : 'accent'}
      collapsed={collapsed}
      testId="desk-badge"
      title={`${counts.open} waiting on you`}
    />
  );
}

/** A control of the sidebar with the label as a tooltip in the collapsed rail. */
function RailTip({
  label,
  collapsed,
  children,
}: {
  label: string;
  collapsed: boolean;
  children: React.ReactElement;
}) {
  if (!collapsed) return children;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side="right"
          sideOffset={10}
          className="z-90 rounded-control bg-fg px-2.5 py-1.5 text-xs font-medium text-canvas shadow-md"
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function Item({
  entry,
  collapsed,
  counts,
  onNavigate,
}: {
  entry: NavEntry;
  collapsed: boolean;
  counts: NavCounts;
  onNavigate?: (() => void) | undefined;
}) {
  const { pathname } = useLocation();
  const active = isActive(entry, pathname);
  const link = (
    <Link
      to={entry.to}
      onClick={onNavigate}
      aria-current={active ? 'page' : undefined}
      data-tour={`nav-${entry.id}`}
      {...(entry.testId ? { 'data-testid': entry.testId } : {})}
      className={cx(
        'group relative flex items-center gap-3 rounded-control text-[14px] font-medium transition-colors duration-100',
        collapsed ? 'size-10 justify-center' : 'min-h-9 px-3 py-1.5 [@media(pointer:coarse)]:min-h-11',
        active
          ? 'bg-side-active text-side-strong shadow-side-active'
          : 'text-side-fg hover:bg-side-hover hover:text-side-strong',
      )}
    >
      {active && (
        <span
          aria-hidden="true"
          className="absolute top-2 bottom-2 -left-2 w-[3px] rounded-r bg-side-indicator"
        />
      )}
      <entry.icon aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
      <span className={collapsed ? 'sr-only' : 'flex-1 truncate'}>{entry.label}</span>
      {entry.id === 'desk' && <DeskPill counts={counts} collapsed={collapsed} />}
    </Link>
  );
  return (
    <RailTip label={entry.label} collapsed={collapsed}>
      {link}
    </RailTip>
  );
}

/**
 * The navigation column: logo, organization, Ask Ada or search, New project (or New card), the main menu, the health
 * line, Settings and the account. Used by the sidebar, the tablet rail and the phone's full-screen menu.
 */
export function SidebarBody({
  sections,
  footer,
  collapsed = false,
  counts,
  holds,
  project,
  canCreateProject = false,
  user,
  onSignOut,
  onNavigate,
  onSearch,
  headerSlot,
  orgSlot,
  flowing = false,
}: {
  sections: NavSection[];
  footer: NavEntry[];
  collapsed?: boolean;
  counts: NavCounts;
  /** Holds waiting for the user's approval on their computers (the health line counts them). */
  holds?: number | undefined;
  project: ProjectDto | null;
  /** Owner or Admin: the create button makes a project; everyone else writes a card. */
  canCreateProject?: boolean;
  user: { id?: string; name: string; email: string; roleLabel: string; avatar?: UserAvatarValue | null };
  onSignOut: () => void;
  onNavigate?: () => void;
  /** Opens the command palette. */
  onSearch?: () => void;
  headerSlot?: React.ReactNode;
  /** The organization switcher, at the top. */
  orgSlot?: React.ReactNode;
  /** The whole column scrolls as one (the phone's full-screen menu) instead of only the link list between a fixed top and bottom. */
  flowing?: boolean;
}) {
  const askLabel = withCeoName('Ask Ada or search', useCeoName());
  const create = canCreateProject
    ? { to: NEW_PROJECT_PATH, label: 'New project' }
    : { to: project ? `/cards/new?project=${project.key}` : '/cards/new', label: 'New card' };
  return (
    <div
      className={cx(
        'on-side flex h-full min-h-0 flex-col text-side-fg',
        flowing && 'overflow-y-auto overscroll-contain',
      )}
    >
      <div
        className={cx(
          'flex h-14 shrink-0 items-center',
          collapsed ? 'justify-center' : 'justify-between px-4',
        )}
      >
        {collapsed ? <LogoMark size={32} /> : <Logo variant="auto" height={28} />}
        {headerSlot}
      </div>
      <div className="space-y-2 px-3 pb-2">
        {orgSlot && <div className="border-b border-side-line pb-2">{orgSlot}</div>}
        {onSearch && (
          <RailTip label={askLabel} collapsed={collapsed}>
            <button
              type="button"
              onClick={() => {
                onNavigate?.();
                onSearch();
              }}
              data-testid="sidebar-search"
              aria-label={`${askLabel} (Ctrl K)`}
              className={cx(
                'flex items-center gap-2 rounded-control border border-side-line bg-side-field text-sm text-side-fg hover:bg-side-hover hover:text-side-strong',
                collapsed ? 'size-10 justify-center' : 'h-10 w-full px-3 [@media(pointer:coarse)]:h-11',
              )}
            >
              <Search aria-hidden="true" className="size-4 shrink-0" />
              {!collapsed && (
                <>
                  <span className="min-w-0 flex-1 truncate text-left">{askLabel}</span>
                  <kbd className="rounded-[6px] border border-side-line px-1.5 font-mono text-xs text-side-label">
                    Ctrl K
                  </kbd>
                </>
              )}
            </button>
          </RailTip>
        )}
        <RailTip label={create.label} collapsed={collapsed}>
          <Link
            to={create.to}
            onClick={onNavigate}
            aria-label={create.label}
            data-testid="sidebar-create"
            className={cx(
              'flex items-center justify-center gap-2 rounded-control bg-accent font-semibold text-accent-fg hover:brightness-95',
              collapsed ? 'size-10' : 'h-10 w-full text-sm [@media(pointer:coarse)]:h-11',
            )}
          >
            <Plus aria-hidden="true" className="size-4" strokeWidth={2.5} />
            {!collapsed && <span>{create.label}</span>}
          </Link>
        </RailTip>
      </div>
      <nav
        aria-label="Main"
        className={cx(
          flowing ? 'flex-none pb-3' : 'min-h-0 flex-1 overflow-y-auto pb-3',
          'flex flex-col px-3',
        )}
      >
        {sections.map((s, i) => (
          <div
            key={s.label}
            className={cx(i > 0 && (collapsed ? 'mt-3 border-t border-side-line pt-3' : 'mt-3'))}
          >
            {collapsed || s.showLabel === false ? (
              <h2 className="sr-only">{s.label}</h2>
            ) : (
              <h2 className="px-3 pt-1 pb-1.5 text-xs font-semibold tracking-wider text-side-label uppercase">
                {s.label}
              </h2>
            )}
            <ul className={cx('space-y-0.5', collapsed && 'flex flex-col items-center')}>
              {s.items.map((e) => (
                <li key={e.id} className="relative">
                  <Item entry={e} collapsed={collapsed} counts={counts} onNavigate={onNavigate} />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="shrink-0 space-y-1 border-t border-side-line p-3 pb-[max(0.75rem,var(--safe-bottom))]">
        <HealthLine holds={holds} collapsed={collapsed} onNavigate={onNavigate} />
        <ul
          className={cx(
            'space-y-0.5 border-t border-side-line pt-1',
            collapsed && 'flex flex-col items-center',
          )}
        >
          {footer.map((e) => (
            <li key={e.id} className="relative">
              <Item entry={e} collapsed={collapsed} counts={counts} onNavigate={onNavigate} />
            </li>
          ))}
        </ul>
        <div className={cx('flex items-center gap-1', collapsed && 'flex-col')}>
          <div className="min-w-0 flex-1">
            <UserMenu
              name={user.name}
              {...(user.id ? { userId: user.id } : {})}
              avatar={user.avatar ?? null}
              email={user.email}
              roleLabel={user.roleLabel}
              collapsed={collapsed}
              onSignOut={onSignOut}
              {...(onNavigate ? { onNavigate } : {})}
            />
          </div>
          <button
            type="button"
            onClick={onSignOut}
            {...(collapsed ? { 'aria-label': 'Sign out', title: 'Sign out' } : {})}
            className={cx(
              'flex items-center justify-center gap-2 rounded-control border border-side-line text-sm font-medium text-side-fg hover:bg-side-hover hover:text-side-strong',
              collapsed ? 'mx-auto size-10' : 'h-9 shrink-0 px-2.5 [@media(pointer:coarse)]:h-11',
            )}
          >
            <LogOut aria-hidden="true" className="size-4" />
            {!collapsed && 'Sign out'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function CollapseButton({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const Icon = collapsed ? ChevronsRight : ChevronsLeft;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      aria-label={collapsed ? 'Expand menu' : 'Collapse menu'}
      className="inline-flex size-8 items-center justify-center rounded-control text-side-label hover:bg-side-hover hover:text-side-strong"
    >
      <Icon aria-hidden="true" className="size-4" />
    </button>
  );
}
