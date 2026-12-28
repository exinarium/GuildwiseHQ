import { buildNav, isActive } from '../components/shell/nav-config.ts';

/**
 * The training videos: one Getting started video and one video per section of the sidebar (see
 * docs/guide/VIDEO-PLAN.md). The files are recorded by `e2e/video/<slug>.spec.ts` into `media/videos/<slug>.*`.
 *
 * Nothing links to a video that has not been recorded, or that shows screens the app no longer has: every link (the
 * Help article, the tour step and the "Watch the video" button of the page help) goes through `publishedVideo` and the
 * other lookups below, which only list entries marked `published` and recorded on the current screens
 * (`screens >= CURRENT_SCREENS`), and the player itself shows nothing when the chapters JSON cannot be loaded. The
 * recording task of a video flips its flag and sets its `screens` to `CURRENT_SCREENS`.
 */
export interface SectionVideoEntry {
  /** Shown above the player. */
  title: string;
  /**
   * The sidebar entry (its id in nav-config) the video explains; `platform` is the platform area; null for Getting started
   * and for the cross-cutting videos that have no sidebar entry of their own (they use `paths` and their Help anchor).
   */
  nav: string | null;
  /** Pages (a pathname prefix) whose page help offers this video, for a video that has no sidebar entry of its own. */
  paths?: string[];
  /** The Help article section the video is shown in: `slug#anchor`. */
  help: string;
  /** Set to true in the commit that adds the recorded files. */
  published: boolean;
  /**
   * The product screens the recording shows (1 = before the 2.0 navigation). Shown only when it is at least
   * CURRENT_SCREENS; a new recording of the current screens sets it to CURRENT_SCREENS.
   */
  screens: number;
}

/** The screens version the app has now; recordings of older screens are kept but not shown. */
export const CURRENT_SCREENS = 2;

/** Recorded, and recorded on the current screens. */
const shown = (e: SectionVideoEntry | undefined): e is SectionVideoEntry =>
  !!e && e.published && e.screens >= CURRENT_SCREENS;

export const GETTING_STARTED_SLUG = 'getting-started';

/** The overview: a twelve-minute tour of the whole product (video/overview-script.md). It is not tied to a sidebar entry. */
export const OVERVIEW_SLUG = 'overview';

export const SECTION_VIDEOS: Record<string, SectionVideoEntry> = {
  [OVERVIEW_SLUG]: {
    title: 'Guildwise HQ: a tour of the whole product',
    nav: null,
    help: 'getting-started#overview-video',
    published: true,
    screens: 1,
  },
  [GETTING_STARTED_SLUG]: {
    title: 'Getting started with Guildwise HQ',
    nav: null,
    help: 'getting-started#training-video',
    published: true,
    screens: 1,
  },
  board: {
    title: 'The Board and your cards',
    nav: 'board',
    help: 'board-and-cards#reading-the-board',
    published: true,
    screens: 1,
  },
  backlog: {
    title: 'The project backlog',
    nav: 'backlog',
    help: 'board-and-cards#backlog',
    published: true,
    screens: 1,
  },
  environments: {
    title: 'Environments: where your app runs',
    nav: 'environments',
    help: 'phases#delivery-recipes',
    published: true,
    screens: 1,
  },
  research: {
    title: 'Research',
    nav: 'research',
    help: 'project-conversion#research-as-a-stage',
    published: true,
    screens: 1,
  },
  desk: { title: 'Your Desk', nav: 'desk', help: 'desk#desk-items', published: true, screens: 1 },
  intake: {
    title: 'Intake: bring in tickets',
    nav: 'intake',
    help: 'intake-and-outbox#intake',
    published: true,
    screens: 1,
  },
  discovery: {
    title: 'Discovery: from an idea to a PRD',
    nav: 'discovery',
    help: 'discovery#start',
    published: true,
    screens: 1,
  },
  boardroom: {
    title: 'Boardroom: a debate with a Chair',
    nav: 'boardroom',
    help: 'boardroom#start',
    published: true,
    screens: 1,
  },
  forms: {
    title: 'Forms: build a form',
    nav: 'forms',
    help: 'forms#build-a-form',
    published: true,
    screens: 1,
  },
  journeys: {
    title: 'Journeys: design a journey',
    nav: 'journeys',
    help: 'journeys#design',
    published: true,
    screens: 1,
  },
  capabilities: {
    title: 'Capabilities and packs',
    nav: 'capabilities',
    help: 'capabilities#packs',
    published: true,
    screens: 1,
  },
  automations: {
    title: 'Automations',
    nav: 'schedules',
    help: 'automations-and-integrations#triggers',
    published: true,
    screens: 1,
  },
  projects: {
    title: 'Projects and their settings',
    nav: 'projects',
    help: 'projects#ranking',
    published: true,
    screens: 1,
  },
  agents: { title: 'Your agents', nav: 'agents', help: 'agents#hiring', published: true, screens: 1 },
  'org-chart': {
    title: 'The org chart',
    nav: 'org-chart',
    help: 'org-chart-and-design#org-chart',
    published: true,
    screens: 1,
  },
  ceo: { title: 'Your CEO', nav: 'ceo', help: 'your-ceo#talking', published: true, screens: 1 },
  'roles-and-workflows': {
    title: 'Roles and workflows',
    nav: 'org',
    help: 'org-chart-and-design#custom-workflows',
    published: true,
    screens: 1,
  },
  workstations: {
    title: 'Workstations',
    nav: 'workstations',
    help: 'workstations-and-installer#add-a-workstation',
    published: true,
    screens: 1,
  },
  releases: { title: 'Releases', nav: 'releases', help: 'phases#releases', published: true, screens: 1 },
  integrations: {
    title: 'Integrations',
    nav: 'integrations',
    help: 'integrations#connect',
    published: true,
    screens: 1,
  },
  // registered before it is recorded: published stays false until the four files are added
  tools: { title: 'Tools', nav: 'tools', help: 'tools#who-may-install', published: false, screens: 1 },
  metrics: { title: 'Metrics', nav: 'metrics', help: 'agents#hr-board', published: true, screens: 1 },
  costs: {
    title: 'Costs and budgets',
    nav: 'costs',
    help: 'budgets-and-costs#monthly-budgets',
    published: true,
    screens: 1,
  },
  interests: {
    title: 'Interests',
    nav: 'interests',
    help: 'interests#run-and-delivery',
    published: true,
    screens: 1,
  },
  ledger: {
    title: 'The Ledger',
    nav: 'ledger',
    help: 'ledger-and-vaults#ledger',
    published: true,
    screens: 1,
  },
  documents: {
    title: 'Documents',
    nav: 'documents',
    help: 'discovery#documents',
    published: true,
    screens: 1,
  },
  vaults: { title: 'Vaults', nav: 'vaults', help: 'ledger-and-vaults#vaults', published: true, screens: 1 },
  settings: {
    title: 'Your settings',
    nav: 'settings',
    help: 'getting-started#your-settings',
    published: true,
    screens: 1,
  },
  organization: {
    title: 'Your organization',
    nav: 'organization',
    help: 'organizations-and-roles#members-and-invitations',
    published: true,
    screens: 1,
  },
  help: {
    title: 'The Help centre',
    nav: 'help',
    help: 'getting-started#the-sidebar',
    published: true,
    screens: 1,
  },
  'ai-runtimes': {
    title: 'AI runtimes and model providers',
    nav: null,
    paths: ['/settings/providers'],
    help: 'ai-runtimes#accounts',
    published: true,
    screens: 1,
  },
  storage: {
    title: 'Storage connections',
    nav: null,
    help: 'storage#connect',
    published: true,
    screens: 1,
  },
  governance: {
    title: 'Governance: approvals, grants, audit and offboarding',
    nav: null,
    help: 'organizations-and-roles#audit-log',
    published: true,
    screens: 1,
  },
  'platform-area': {
    title: 'The platform area',
    nav: 'platform',
    help: 'organizations-and-roles#platform-area',
    published: true,
    screens: 1,
  },
};

/** Where the chapters JSON of a video is served from (the player reads everything else from it). */
export const videoInfoUrl = (slug: string): string => `/videos/${slug}.json`;

/**
 * The registered video of a slug that may be shown (or undefined: not registered, not recorded yet, or recorded on
 * screens the app no longer has).
 */
export function publishedVideo(slug: string): SectionVideoEntry | undefined {
  const e = SECTION_VIDEOS[slug];
  return shown(e) ? e : undefined;
}

/** The shown video (published, on the current screens) that explains a sidebar entry (by its nav id), with its slug. */
export function videoForNav(nav: string): (SectionVideoEntry & { slug: string }) | undefined {
  for (const [slug, e] of Object.entries(SECTION_VIDEOS))
    if (shown(e) && e.nav === nav) return { ...e, slug };
  return undefined;
}

/** The shown section videos of a Help article (`slug` of the article), each with the heading it follows. */
export function videosForArticle(
  article: string,
): Array<SectionVideoEntry & { slug: string; anchor: string }> {
  return Object.entries(SECTION_VIDEOS).flatMap(([slug, e]) => {
    const [a, anchor] = e.help.split('#');
    return shown(e) && slug !== GETTING_STARTED_SLUG && a === article && anchor
      ? [{ ...e, slug, anchor }]
      : [];
  });
}

/** Help sections (`article#anchor`) that only talk about videos: shown while at least one of these videos is. */
const VIDEO_SECTIONS: Record<string, () => string[]> = {
  'getting-started#overview-video': () => [OVERVIEW_SLUG],
  'getting-started#training-video': () => [GETTING_STARTED_SLUG],
  'getting-started#videos': () =>
    Object.keys(SECTION_VIDEOS).filter((s) => s !== OVERVIEW_SLUG && s !== GETTING_STARTED_SLUG),
};

const sectionHidden = (ref: string): boolean => {
  const videos = VIDEO_SECTIONS[ref];
  return !!videos && !videos().some((slug) => publishedVideo(slug));
};

/** The anchors of an article's video-only sections that are hidden now (none of their videos is shown). */
export function hiddenHelpSections(article: string): ReadonlySet<string> {
  const hidden = new Set<string>();
  for (const ref of Object.keys(VIDEO_SECTIONS)) {
    const [a, anchor] = ref.split('#');
    if (a === article && anchor && sectionHidden(ref)) hidden.add(anchor);
  }
  return hidden;
}

/** Whether a help link (`/help/slug#anchor` or `slug#anchor`) points into a hidden video-only section. */
export function isHiddenHelpRef(ref: string): boolean {
  const bare = ref.replace(/^\/help\//, '');
  return sectionHidden(bare);
}

/** The nav id of the sidebar section a page belongs to (the last matching entry is the most specific one). */
export function navIdForPath(pathname: string): string | null {
  if (pathname.startsWith('/platform')) return 'platform';
  const { sections, footer, moved } = buildNav({
    projectKey: '_',
    hasResearch: true,
    hasEnvironments: true,
    canManage: true,
  });
  // the pages that left the main menu come last: the most specific entry wins (Computers over Settings, Backlog over Projects)
  const all = [...sections.flatMap((s) => s.items), ...footer, ...moved];
  let found: string | null = null;
  for (const e of all) if (isActive(e, pathname)) found = e.id;
  return found;
}

/** The shown video (published, on the current screens) of the page at `pathname`, if there is one. */
export function videoForPath(pathname: string): (SectionVideoEntry & { slug: string }) | undefined {
  for (const [slug, e] of Object.entries(SECTION_VIDEOS))
    if (shown(e) && e.paths?.some((p) => pathname === p || pathname.startsWith(`${p}/`)))
      return { ...e, slug };
  const nav = navIdForPath(pathname);
  return nav ? videoForNav(nav) : undefined;
}
