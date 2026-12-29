import { withCeoName } from '@aom/shared';
import {
  Building2,
  CircleUser,
  GitBranch,
  Home,
  Laptop,
  LayoutGrid,
  Sparkles,
  UserCog,
  Watch,
  Wrench,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { NavLink, Outlet } from 'react-router';
import { useCeoName } from '../../components/ceo/useCeoName.ts';
import { cx } from '../../components/ui.tsx';
import { useActiveOrgRole } from '../../lib/orgRole.ts';

/** The Settings sub-navigation (board s-01; pills on a phone, p-12), in the drawn order. */
export const SETTINGS_NAV: Array<{ to: string; label: string; icon: ReactNode; end?: boolean }> = [
  { to: '/settings', label: 'Overview', icon: <Home className="size-4" aria-hidden="true" />, end: true },
  { to: '/settings/computers', label: 'Computers', icon: <Laptop className="size-4" aria-hidden="true" /> },
  { to: '/settings/ai', label: 'AI accounts', icon: <Sparkles className="size-4" aria-hidden="true" /> },
  { to: '/settings/code', label: 'Code hosting', icon: <GitBranch className="size-4" aria-hidden="true" /> },
  { to: '/settings/tools', label: 'Tools', icon: <Wrench className="size-4" aria-hidden="true" /> },
  {
    to: '/settings/devices',
    label: 'Phones and watches',
    icon: <Watch className="size-4" aria-hidden="true" />,
  },
  { to: '/settings/ada', label: 'Ada', icon: <UserCog className="size-4" aria-hidden="true" /> },
  { to: '/settings/org', label: 'Organization', icon: <Building2 className="size-4" aria-hidden="true" /> },
];
/** Not drawn: below a divider (pending the owner's words). */
export const SETTINGS_NAV_MORE = [
  {
    to: '/settings/account',
    label: 'Your account',
    icon: <CircleUser className="size-4" aria-hidden="true" />,
  },
  { to: '/settings/more', label: 'More pages', icon: <LayoutGrid className="size-4" aria-hidden="true" /> },
];

const linkCls = ({ isActive }: { isActive: boolean }) =>
  cx(
    'flex min-h-9 items-center gap-2 rounded-[6px] px-3 text-sm',
    isActive ? 'bg-sunken font-medium text-fg' : 'text-subtle hover:bg-sunken hover:text-fg',
  );
const pillCls = ({ isActive }: { isActive: boolean }) =>
  cx(
    'inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-sm',
    isActive ? 'border-fg bg-fg text-bg' : 'border-line text-fg',
  );

/** Settings: the section navigation, with the section's page beside it (below it on a phone). */
export function SettingsLayout() {
  // Ada's settings are for owners and admins (GW2-06 ada-18): members do not see the entry.
  const role = useActiveOrgRole();
  const ceoName = useCeoName();
  const label = (s: string) => withCeoName(s, ceoName);
  const nav = role === 'member' ? SETTINGS_NAV.filter((n) => n.to !== '/settings/ada') : SETTINGS_NAV;
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 md:flex-row md:items-start">
      <nav
        aria-label="Settings sections"
        className="hidden w-[220px] shrink-0 rounded-[10px] border border-line p-2 md:block"
      >
        <ul className="flex flex-col gap-0.5">
          {nav.map((n) => (
            <li key={n.to}>
              <NavLink to={n.to} end={n.end} className={linkCls}>
                {n.icon}
                {label(n.label)}
              </NavLink>
            </li>
          ))}
        </ul>
        <hr className="my-2 border-line" />
        <ul className="flex flex-col gap-0.5">
          {SETTINGS_NAV_MORE.map((n) => (
            <li key={n.to}>
              <NavLink to={n.to} className={linkCls}>
                {n.icon}
                {n.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <nav
        aria-label="Settings sections on a phone"
        className="-mx-1 flex gap-2 overflow-x-auto px-1 md:hidden"
      >
        {[...nav, ...SETTINGS_NAV_MORE].map((n) => (
          <NavLink key={n.to} to={n.to} end={'end' in n ? n.end : false} className={pillCls}>
            {label(n.label)}
          </NavLink>
        ))}
      </nav>
      <div className="min-w-0 flex-1">
        <Outlet />
      </div>
    </div>
  );
}
