import { DEFAULT_CEO_NAME, ORG_TERMS, type OrgTerms } from '@aom/shared';
import {
  BookOpen,
  BookOpenText,
  BriefcaseBusiness,
  Building2,
  ChartColumn,
  Cloud,
  Coins,
  Compass,
  FileText,
  FolderKanban,
  House,
  Inbox,
  KanbanSquare,
  LayoutGrid,
  LifeBuoy,
  Lightbulb,
  ListTodo,
  type LucideIcon,
  Network,
  Plug,
  Puzzle,
  Rocket,
  Route,
  Server,
  Settings,
  Timer,
  UserCog,
  Users,
  Vault,
  Workflow,
  Wrench,
} from 'lucide-react';
import { RELEASES_PATH } from '../../lib/paths.ts';

export interface NavEntry {
  /** Stable key (also the test-id suffix). */
  id: string;
  label: string;
  to: string;
  icon: LucideIcon;
  /** Route predicate for the active state (default: pathname starts with `to`). */
  match?: (pathname: string) => boolean;
  testId?: string;
  /** Hidden for roles below Owner/Admin (the server enforces it regardless). */
  managerOnly?: boolean;
  /** Earlier names the search also finds the page by (for example Workstations for Computers). */
  aliases?: string[];
}
export interface NavSection {
  label: string;
  items: NavEntry[];
  /** The heading is shown (the first group of the main menu has none). */
  showLabel?: boolean;
}

export type MovedGroup = 'project' | 'work' | 'organization' | 'knowledge' | 'help';

/** A page that is not in the main menu: listed on Settings (More pages) and in search. */
export interface MovedEntry extends NavEntry {
  group: MovedGroup;
  /** A page of the current project: Projects is highlighted on it, not Settings. */
  project?: boolean;
}

export const MOVED_GROUP_LABEL: Record<MovedGroup, string> = {
  project: 'Current project',
  work: 'Work',
  organization: 'Organization',
  knowledge: 'Knowledge',
  help: 'Help',
};

/** Project pages with an entry of their own: the Board entry is not highlighted on them. */
const OWN_ENTRY = /\/(backlog|environments|research)\/?$/;
/** A computer's Integrations page: under /settings/computers, but the Integrations entry is highlighted. */
const WORKSTATION_INTEGRATIONS = /^\/settings\/computers\/[^/]+\/integrations/;

export interface NavOptions {
  projectKey: string | null;
  /** The current project has published research notes or started as research: it gets a Research entry. */
  hasResearch?: boolean;
  /** The current project delivers code (it has an Environments page: where its app runs). */
  hasEnvironments?: boolean;
  /** Owner or Admin of the active organization. */
  canManage?: boolean;
  /** Feature flags of the active organization (a switched-off feature leaves the nav; its data is kept). */
  features?: Record<string, boolean>;
  /** Business mode: no deploy surfaces (Environments, Releases). */
  business?: boolean;
  /** A platform account has no work nav at all. */
  platform?: boolean;
  /** The words of the org's mode (default: the developer words). */
  terms?: OrgTerms;
  /** The name the organization gave its CEO (the CEO entry is labelled with it; Ada when none is set). */
  ceoName?: string;
}

/** The pages that are not in the main menu, with the gating they always had. */
function buildMoved(opts: NavOptions): MovedEntry[] {
  const terms = opts.terms ?? ORG_TERMS.dev;
  const {
    projectKey,
    hasResearch = false,
    hasEnvironments = false,
    canManage = false,
    features = {},
    business = false,
  } = opts;
  const on = (f: string) => features[f] !== false;
  const moved: MovedEntry[] = [
    {
      id: 'board',
      label: 'Board',
      to: projectKey ? `/p/${projectKey}/board` : '/projects',
      icon: KanbanSquare,
      group: 'project',
      project: true,
      // a project page is the Board unless it is one of the project's own entries (Backlog, Environments, Research)
      match: (p) => (p.startsWith('/p/') && !OWN_ENTRY.test(p)) || p.startsWith('/cards/'),
    },
  ];
  if (projectKey)
    moved.push({
      id: 'backlog',
      label: 'Backlog',
      to: `/p/${projectKey}/backlog`,
      icon: ListTodo,
      testId: 'nav-backlog',
      group: 'project',
      project: true,
      match: (p) => p.endsWith('/backlog'),
    });
  if (projectKey && hasEnvironments && !business)
    moved.push({
      id: 'environments',
      label: 'Environments',
      to: `/p/${projectKey}/environments`,
      icon: Cloud,
      testId: 'nav-environments',
      group: 'project',
      project: true,
      match: (p) => p.endsWith('/environments'),
    });
  if (hasResearch && projectKey)
    moved.push({
      id: 'research',
      label: 'Research',
      to: `/p/${projectKey}/research`,
      icon: BookOpenText,
      testId: 'nav-research',
      group: 'project',
      project: true,
      match: (p) => p.endsWith('/research'),
    });
  if (on('integrations') && canManage)
    moved.push({ id: 'intake', label: 'Intake', to: '/intake', icon: BriefcaseBusiness, group: 'work' });
  // Every member can start a Discovery or Boardroom session (R2); each is private to the people in it.
  moved.push(
    {
      id: 'discovery',
      label: 'Discovery',
      to: '/discovery',
      icon: Compass,
      testId: 'nav-discovery',
      group: 'work',
    },
    {
      id: 'boardroom',
      label: 'Boardroom',
      to: '/boardroom',
      icon: Users,
      testId: 'nav-boardroom',
      group: 'work',
    },
    { id: 'schedules', label: 'Automations', to: '/automations', icon: Timer, group: 'work' },
    {
      id: 'workstations',
      label: 'Computers',
      to: '/settings/computers',
      icon: Server,
      aliases: ['Workstations'],
      group: 'organization',
      // a computer's Integrations page belongs to the Integrations entry
      match: (p) =>
        (p === '/settings/computers' || p.startsWith('/settings/computers/')) &&
        !WORKSTATION_INTEGRATIONS.test(p),
    },
    {
      id: 'org-chart',
      label: 'Org chart',
      to: '/org-chart',
      icon: Network,
      testId: 'nav-org-chart',
      group: 'organization',
    },
  );
  if (canManage)
    moved.push({
      id: 'ceo',
      label: opts.ceoName ?? DEFAULT_CEO_NAME,
      aliases: ['CEO'],
      to: '/org/ceo',
      icon: UserCog,
      testId: 'nav-ceo',
      group: 'organization',
    });
  moved.push({
    id: 'org',
    label: 'Roles & workflows',
    to: '/org',
    icon: Workflow,
    group: 'organization',
    match: (p) => p === '/org' || p.startsWith('/org/workflows'),
  });
  if (!business)
    moved.push({
      id: 'releases',
      label: 'Releases',
      to: RELEASES_PATH,
      icon: Rocket,
      testId: 'nav-releases',
      group: 'organization',
    });
  moved.push({
    id: 'integrations',
    label: 'Integrations',
    to: '/integrations',
    icon: Plug,
    match: (p) => p.startsWith('/integrations') || WORKSTATION_INTEGRATIONS.test(p),
    testId: 'nav-integrations',
    group: 'organization',
  });
  if (canManage)
    moved.push({
      id: 'tools',
      label: 'Tools',
      to: '/settings/tools',
      icon: Wrench,
      testId: 'nav-tools',
      group: 'organization',
    });
  moved.push({ id: 'metrics', label: 'Metrics', to: '/metrics', icon: ChartColumn, group: 'organization' });
  if (canManage)
    moved.push({
      id: 'costs',
      label: 'Costs',
      to: '/costs',
      icon: Coins,
      testId: 'nav-costs',
      group: 'organization',
    });
  moved.push({
    id: 'organization',
    label: 'Organization',
    to: '/settings/org',
    icon: Building2,
    testId: 'nav-organization',
    group: 'organization',
  });
  if (on('interests'))
    moved.push({
      id: 'interests',
      label: 'Interests',
      to: '/interests',
      icon: Lightbulb,
      testId: 'nav-interests',
      group: 'knowledge',
    });
  moved.push(
    {
      id: 'ledger',
      label: terms.ledger,
      to: '/ledger',
      icon: BookOpen,
      testId: 'nav-ledger',
      group: 'knowledge',
      ...(terms.ledger !== 'Ledger' ? { aliases: ['Ledger'] } : {}),
    },
    {
      id: 'documents',
      label: 'Documents',
      to: '/documents',
      icon: FileText,
      testId: 'nav-documents',
      group: 'knowledge',
    },
  );
  if (canManage)
    moved.push({
      id: 'vaults',
      label: terms.vaultsPage,
      to: '/settings/vaults',
      icon: Vault,
      testId: 'nav-vaults',
      group: 'knowledge',
      ...(terms.vaultsPage !== 'Vaults' ? { aliases: ['Vaults'] } : {}),
    });
  // R3a: every member writes capabilities of their own here; the other tabs are for Owners and Admins
  moved.push(
    {
      id: 'capabilities',
      label: 'Capabilities',
      to: '/settings/capabilities',
      icon: Puzzle,
      testId: 'nav-capabilities',
      group: 'knowledge',
    },
    { id: 'help', label: 'Help', to: '/help', icon: LifeBuoy, testId: 'nav-help', group: 'help' },
  );
  return moved;
}

/**
 * The navigation as data. `sections` is the main menu (Home, Desk, Projects, Team; Business: Journeys, Apps & forms),
 * `footer` is Settings, and `moved` lists every other page (on Settings and in search) with the gating it always had.
 */
export function buildNav(opts: NavOptions): {
  sections: NavSection[];
  footer: NavEntry[];
  moved: MovedEntry[];
} {
  const moved = buildMoved(opts);
  const sections: NavSection[] = [
    {
      label: 'Main',
      showLabel: false,
      items: [
        { id: 'home', label: 'Home', to: '/', icon: House, testId: 'nav-home', match: (p) => p === '/' },
        { id: 'desk', label: 'Desk', to: '/desk', icon: Inbox },
        {
          id: 'projects',
          label: 'Projects',
          to: '/projects',
          icon: FolderKanban,
          aliases: ['Board'],
          match: (p) =>
            p === '/projects' || p.startsWith('/projects/') || p.startsWith('/p/') || p.startsWith('/cards/'),
        },
        {
          id: 'agents',
          label: 'Team',
          to: '/team',
          icon: Users,
          testId: 'nav-team',
          aliases: ['Agents', 'HR'],
          match: (p) => p === '/team' || p === '/agents' || p.startsWith('/agents/') || p === '/hr',
        },
      ],
    },
    {
      label: 'Business',
      showLabel: true,
      items: [
        { id: 'journeys', label: 'Journeys', to: '/journeys', icon: Route },
        {
          id: 'forms',
          label: 'Apps & forms',
          to: '/forms',
          icon: LayoutGrid,
          testId: 'nav-forms',
          aliases: ['Forms', 'Apps and forms'],
        },
      ],
    },
  ];
  const footer: NavEntry[] = [
    {
      id: 'settings',
      label: 'Settings',
      to: '/settings',
      icon: Settings,
      testId: 'nav-settings',
      // pages that moved out of the main menu live under Settings
      match: (p) =>
        p === '/settings' || p.startsWith('/settings/') || moved.some((m) => !m.project && isActive(m, p)),
    },
  ];
  return { sections, footer, moved };
}

export const isActive = (e: NavEntry, pathname: string): boolean =>
  e.match ? e.match(pathname) : pathname === e.to || pathname.startsWith(`${e.to}/`);
