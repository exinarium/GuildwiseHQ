import { ListChecks } from 'lucide-react';
import { Link } from 'react-router';
import { useSetupChecklist } from '../../api/queries/setup.ts';
import { cx } from '../ui.tsx';

const LABEL = 'Setup not finished';

/** The sidebar line (board w-01) back to the setup hub, while a required step is open. */
export function SetupNotFinishedLink({
  collapsed = false,
  onNavigate,
}: {
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const { data } = useSetupChecklist();
  const hub = data?.hub;
  if (!hub || hub.allRequiredDone) return null;
  return (
    <Link
      to="/start"
      data-testid="setup-not-finished"
      aria-label={collapsed ? LABEL : undefined}
      title={LABEL}
      onClick={onNavigate}
      className={cx(
        'flex items-center gap-2 rounded-control border border-side-line text-sm font-medium text-side-fg hover:bg-side-hover hover:text-side-strong',
        collapsed ? 'mx-auto size-10 justify-center' : 'h-10 w-full px-3 [@media(pointer:coarse)]:h-11',
      )}
    >
      <ListChecks aria-hidden="true" className="size-4 shrink-0" />
      {!collapsed && <span className="min-w-0 flex-1 truncate text-left">{LABEL}</span>}
    </Link>
  );
}
