import { useNavigate } from 'react-router';
import { useProject } from '../api/queries/projects.ts';
import { useNav } from './shell/useNav.ts';
import { Menu, MenuItem } from './ui/Menu.tsx';
import { Tabs } from './ui/Tabs.tsx';

export type ProjectMainTab = 'overview' | 'board' | 'stack' | 'where-it-runs';
export type ProjectExtraTab = 'backlog' | 'pull-requests';

export const PROJECT_TABS: { id: ProjectMainTab; label: string; path: (key: string) => string }[] = [
  { id: 'overview', label: 'Overview', path: (k) => `/p/${k}` },
  { id: 'board', label: 'Board', path: (k) => `/p/${k}/board` },
  { id: 'stack', label: 'Stack and tools', path: (k) => `/p/${k}/stack` },
  { id: 'where-it-runs', label: 'Where it runs', path: (k) => `/p/${k}/where-it-runs` },
];

const EXTRA: Record<ProjectExtraTab, string> = { backlog: 'Backlog', 'pull-requests': 'Pull requests' };

/**
 * The tabs under a project's page header (w-12 to w-15): Overview, Board, Stack and tools and Where it runs. The other
 * project pages open from `More`; on one of them (Backlog, Pull requests) the row adds that page as a fifth, selected tab.
 */
export function ProjectTabs({
  projectKey,
  projectId,
  active,
}: {
  projectKey: string;
  projectId?: string;
  active: ProjectMainTab | ProjectExtraTab;
}) {
  const navigate = useNavigate();
  const detail = useProject(projectId);
  const nav = useNav();
  const showPrs = active === 'pull-requests' || !!detail.data?.repos?.some((r) => r.prOnly && !r.removedAt);
  const extra = active === 'backlog' || active === 'pull-requests' ? active : null;
  const more: Array<{ id: string; label: string; to: string }> = [
    ...nav.moved
      .filter((m) => m.group === 'project' && m.id !== 'board')
      .map((m) => ({ id: m.id, label: m.label, to: m.to })),
    ...(showPrs
      ? [{ id: 'pull-requests', label: 'Pull requests', to: `/p/${projectKey}/pull-requests` }]
      : []),
    { id: 'archive', label: 'Archive', to: `/p/${projectKey}/archive` },
    ...(projectId
      ? [{ id: 'settings', label: 'Project settings', to: `/projects/${projectId}/settings` }]
      : []),
  ];
  // useNav reads the project from the address; make sure each entry points at this project
  const fixed = more.filter((m) => m.id !== 'backlog' || m.to.includes(`/p/${projectKey}/`));
  if (!fixed.some((m) => m.id === 'backlog'))
    fixed.unshift({ id: 'backlog', label: 'Backlog', to: `/p/${projectKey}/backlog` });
  return (
    <div className="flex items-end gap-1">
      <Tabs
        label="Project sections"
        prefix="project"
        className="min-w-0 flex-1"
        value={active}
        tabs={[
          ...PROJECT_TABS.map((t) => ({ id: t.id, label: t.label, testId: `project-tab-${t.id}` })),
          ...(extra ? [{ id: extra, label: EXTRA[extra], testId: `project-tab-${extra}` }] : []),
        ]}
        onChange={(id) => {
          if (id === active) return;
          const tab = PROJECT_TABS.find((t) => t.id === id);
          navigate(tab ? tab.path(projectKey) : `/p/${projectKey}/${id}`);
        }}
      />
      <div className="mb-5 shrink-0 border-b border-line pb-1" data-testid="project-more">
        <Menu label="More project pages">
          {fixed.map((m) => (
            <MenuItem key={m.id} onSelect={() => navigate(m.to)}>
              {m.label}
            </MenuItem>
          ))}
        </Menu>
      </div>
    </div>
  );
}
