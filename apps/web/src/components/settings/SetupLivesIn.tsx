import { type SetupHome, type SetupState, settingsLink, summarizeSetup } from '../../lib/service-home.ts';
import { Badge, ButtonLink } from '../ui.tsx';
import { livesIn, setupLine, SETUP_LIVES_IN_WORDS as W } from './setup-lives-in-words.ts';

const TONE = {
  connected: 'success',
  attention: 'warning',
  not_connected: 'neutral',
  unknown: 'neutral',
} as const;

/**
 * A short status of a computer's code hosts or AI accounts, with a link to the one Settings page where they are set
 * up. Read-only: nothing here changes a connection.
 */
export function SetupLivesIn({
  home,
  workstationId,
  facts,
}: {
  home: SetupHome;
  workstationId: string;
  /** Undefined while loading or not reported. */
  facts: Array<{ label: string; state: SetupState }> | undefined;
}) {
  const s = facts ? summarizeSetup(facts) : { state: 'unknown' as const, names: [] };
  return (
    <div
      data-testid={`setup-lives-in-${home}`}
      data-state={s.state}
      className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-line px-3 py-2"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-fg">{W.title[home]}</span>
          <Badge tone={TONE[s.state]}>{W.badge[s.state]}</Badge>
        </div>
        <p className="text-sm text-fg" data-testid={`setup-lives-in-${home}-line`}>
          {setupLine(s.state, s.names)}
        </p>
        <p className="text-xs text-muted">{livesIn(home)}</p>
      </div>
      <ButtonLink
        size="sm"
        to={settingsLink(home, { computer: workstationId })}
        data-testid={`setup-lives-in-${home}-link`}
      >
        {W.open[home]}
      </ButtonLink>
    </div>
  );
}
