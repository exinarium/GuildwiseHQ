import { Link } from 'react-router';
import { useReleaseBadgeCounts } from '../../api/queries/delivery.ts';
import { useDesk } from '../../api/queries/desk.ts';
import { MOVED_GROUP_LABEL, type MovedEntry, type MovedGroup } from '../shell/nav-config.ts';
import { CountPill } from '../shell/Sidebar.tsx';
import { useNav } from '../shell/useNav.ts';
import { Panel } from '../ui.tsx';

const GROUPS: MovedGroup[] = ['project', 'work', 'organization', 'knowledge', 'help'];

function Row({ entry, badge }: { entry: MovedEntry; badge?: React.ReactNode }) {
  return (
    <li>
      <Link
        to={entry.to}
        data-testid={`settings-link-${entry.id}`}
        className="flex min-h-10 items-center gap-3 rounded-control px-2 py-1.5 text-sm font-medium text-fg hover:bg-sunken [@media(pointer:coarse)]:min-h-11"
      >
        <entry.icon aria-hidden="true" className="size-4 shrink-0 text-muted" strokeWidth={1.75} />
        <span className="min-w-0 flex-1 truncate">{entry.label}</span>
        {badge}
      </Link>
    </li>
  );
}

/** Settings > More pages: every page that is not in the main menu, grouped, with the badges they had in the sidebar. */
export function MorePagesPanel() {
  const { moved, project, business } = useNav();
  const desk = useDesk();
  // Business view has no Releases page, so it makes no release-queue request either.
  const releases = useReleaseBadgeCounts(!business);
  const holds = desk.data?.counts?.workstationHolds ?? 0;
  const badgeOf = (e: MovedEntry) => {
    if (e.id === 'workstations')
      return (
        <CountPill
          count={holds}
          tone="accent"
          testId="workstations-badge"
          title={`${holds} waiting for your approval`}
        />
      );
    if (e.id === 'releases')
      return (
        <CountPill
          count={releases.total}
          tone="accent"
          testId="releases-badge"
          title={`${releases.waiting} waiting to release, ${releases.ship} Ship release`}
        />
      );
    return undefined;
  };
  return (
    <Panel>
      <section aria-labelledby="more-pages-title" data-testid="more-pages">
        <h2 id="more-pages-title" className="text-lg font-semibold text-fg">
          More pages
        </h2>
        <p className="text-sm text-muted">
          Pages that are not in the main menu. Search finds them too (Ctrl K).
        </p>
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          {GROUPS.map((g) => {
            const items = moved.filter((m) => m.group === g && (g !== 'project' || project));
            if (items.length === 0) return null;
            const heading =
              g === 'project' && project
                ? `${MOVED_GROUP_LABEL.project}: ${project.name}`
                : MOVED_GROUP_LABEL[g];
            return (
              <div key={g}>
                <h3 className="px-2 pb-1 text-xs font-semibold tracking-wider text-subtle uppercase">
                  {heading}
                </h3>
                <ul>
                  {items.map((e) => (
                    <Row key={e.id} entry={e} badge={badgeOf(e)} />
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </section>
    </Panel>
  );
}
