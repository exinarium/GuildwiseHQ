import type { AgentDto } from '@aom/shared';
import { Link } from 'react-router';
import { AgentAvatar } from '../Face.tsx';
import { Panel, StatusDot } from '../ui.tsx';
import type { Activity } from './activity.ts';
import type { RoleLine } from './roleLines.ts';
import { ANY_PROJECT } from './words.ts';

const TONE = {
  working: 'brand',
  waiting: 'warning',
  failed: 'danger',
  stopped: 'neutral',
} as const;

/** The projects line: keys, at most three, then "+N"; "Any project" when the agent may work anywhere. */
export function projectsLine(allowed: string[] | null, keyOf: (id: string) => string | undefined): string {
  if (allowed === null) return ANY_PROJECT;
  const keys = allowed.map((id) => keyOf(id)).filter((k): k is string => !!k);
  if (keys.length === 0) return ANY_PROJECT;
  const shown = keys.slice(0, 3).join(', ');
  return keys.length > 3 ? `${shown} +${keys.length - 3}` : shown;
}

export function TeamTile({
  agent,
  line,
  projects,
  activity,
}: {
  agent: AgentDto;
  line: RoleLine;
  projects: string;
  activity: Activity;
}) {
  return (
    <Panel className="flex flex-col gap-2" data-testid={`team-tile-${agent.name}`}>
      <div className="flex items-start gap-3" data-state={activity.kind}>
        <AgentAvatar
          agentId={agent.id}
          name={agent.name}
          size={40}
          {...(agent.avatarSeed ? { seed: agent.avatarSeed } : {})}
          {...(agent.avatarStyle ? { style: agent.avatarStyle } : {})}
        />
        <div className="min-w-0 flex-1">
          <Link
            to={`/agents#${agent.id}`}
            className="inline-flex min-h-11 items-center font-semibold text-fg hover:underline sm:min-h-0"
          >
            {agent.name}
          </Link>
          <p className="text-sm text-muted">{line.title}</p>
        </div>
      </div>
      {line.does && <p className="text-sm text-muted">{line.does}</p>}
      <p className="text-xs text-subtle" data-testid="team-projects">
        {projects}
      </p>
      <div data-testid="team-activity" data-state={activity.kind}>
        {activity.kind === 'idle' ? (
          <span className="text-sm text-muted">{activity.text}</span>
        ) : (
          <StatusDot tone={TONE[activity.kind]} pulse={activity.kind === 'working'}>
            {activity.text}
          </StatusDot>
        )}
      </div>
    </Panel>
  );
}
