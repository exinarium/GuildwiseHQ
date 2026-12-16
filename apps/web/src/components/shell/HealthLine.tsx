import * as Tooltip from '@radix-ui/react-tooltip';
import { Link } from 'react-router';
import { useSetupChecklistUi } from '../setup/SetupChecklist.tsx';
import { cx } from '../ui/cx.ts';
import { type ShellHealth, useShellHealth } from './useShellHealth.ts';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The words of each state of the health line. */
export function healthText(h: ShellHealth): { text: string; title: string } {
  switch (h.state) {
    case 'loading':
      return { text: 'Checking…', title: 'Checking your computers and setup' };
    case 'failed':
      return {
        text: 'Could not check',
        title: 'Could not check your computers and setup. Open Settings to try again.',
      };
    case 'check': {
      const parts = [
        ...(h.offline > 0 ? [`${h.offline} offline`] : []),
        ...(h.holds > 0 ? [`${h.holds} waiting for your approval`] : []),
      ];
      return {
        text: plural(h.count, 'thing to check', 'things to check'),
        title: `Computers: ${parts.join(', ')}`,
      };
    }
    case 'setup':
      return { text: 'Setup not finished', title: 'Setup not finished: open the Get started list' };
    default:
      return { text: 'Everything is running', title: 'Everything is running' };
  }
}

const DOT: Record<ShellHealth['state'], string> = {
  ok: 'animate-pulse-soft bg-success-fill',
  check: 'bg-warning-fill',
  setup: 'bg-warning-fill',
  loading: 'bg-side-label',
  failed: 'border-2 border-danger-solid bg-transparent',
};

/** The health line of the sidebar: one dot and one line of text. In the rail, the dot with a tooltip. */
export function HealthLine({
  holds,
  collapsed = false,
  onNavigate,
}: {
  holds: number | undefined;
  collapsed?: boolean;
  onNavigate?: (() => void) | undefined;
}) {
  const health = useShellHealth(holds);
  const setupUi = useSetupChecklistUi();
  const { text, title } = healthText(health);
  const className = cx(
    'flex w-full items-center gap-2.5 rounded-control text-[13px] font-medium text-side-fg hover:bg-side-hover hover:text-side-strong',
    collapsed ? 'mx-auto size-10 justify-center' : 'min-h-9 px-3 py-1.5 [@media(pointer:coarse)]:min-h-11',
  );
  const body = (
    <>
      <span aria-hidden="true" className={cx('size-2.5 shrink-0 rounded-full', DOT[health.state])} />
      <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate text-left'}>{text}</span>
    </>
  );
  const common = {
    'data-testid': 'health-line',
    'data-state': health.state,
    'data-tour': 'nav-health',
    title,
    className,
  };
  const control =
    health.state === 'setup' ? (
      <button
        type="button"
        {...common}
        aria-haspopup="dialog"
        onClick={() => {
          onNavigate?.();
          setupUi.setOpen(true);
        }}
      >
        {body}
      </button>
    ) : (
      <Link to={health.state === 'check' ? '/workstations' : '/settings'} onClick={onNavigate} {...common}>
        {body}
      </Link>
    );
  if (!collapsed) return control;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{control}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side="right"
          sideOffset={10}
          className="z-90 rounded-control bg-fg px-2.5 py-1.5 text-xs font-medium text-canvas shadow-md"
        >
          {text}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
