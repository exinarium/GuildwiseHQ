import { type DeskItemDto, type HomeSummary, type ProjectDto, withCeoName } from '@aom/shared';
import { Link } from 'react-router';
import { useCanManageOrg } from '../../lib/orgRole.ts';
import { useCeoName } from '../ceo/useCeoName.ts';
import { AgentAvatar } from '../Face.tsx';
import { Callout } from '../ui/Callout.tsx';
import { Avatar } from '../ui.tsx';
import {
  agentsTile,
  aiPlanTile,
  cardsTile,
  chipTitle,
  computersTile,
  firstName,
  greetingFor,
  homeDate,
  needsYouLabel,
  stageVerb,
} from './format.ts';
import { HOME_WORDS, NEW_PROJECT_PATH } from './words.ts';

const card = 'rounded-card border border-line bg-surface p-4';

/** A progress ring: `done` of `total` cards. */
export function Ring({ done, total, size = 40 }: { done: number; total: number; size?: number }) {
  const r = size / 2 - 3;
  const c = 2 * Math.PI * r;
  const share = total > 0 ? Math.min(1, done / total) : 0;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={4} className="stroke-sunken" />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={4}
        strokeDasharray={c}
        strokeDashoffset={c * (1 - share)}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        className="stroke-brand"
      />
    </svg>
  );
}

export function Greeting({ name, now }: { name: string | null | undefined; now: Date }) {
  const first = firstName(name);
  return (
    <header>
      <p className="text-xs font-semibold tracking-wide text-muted uppercase">{homeDate(now)}</p>
      <h1 className="text-2xl font-semibold">
        {greetingFor(now.getHours())}
        {first ? `, ${first}` : ''}
      </h1>
    </header>
  );
}

/** `N things need you` with up to three waiting items and `Open Desk`; with none, the drawn `Nothing needs you.` */
export function NeedsYouBanner({
  count,
  items,
  hasProject,
}: {
  count: number;
  items: DeskItemDto[];
  hasProject: boolean;
}) {
  if (count === 0) {
    if (!hasProject) return null;
    return (
      <Callout tone="success" title="Nothing needs you." data-testid="home-nothing">
        The team is working. You will hear from them on your Desk.
      </Callout>
    );
  }
  const waiting = items.filter((i) => (i.attention ?? 'waiting') === 'waiting').slice(0, 3);
  return (
    <section
      aria-label="Needs you"
      data-testid="home-needs-you"
      className="flex flex-wrap items-center gap-3 rounded-card bg-lime-300 p-4 text-neutral-900"
    >
      <p className="text-lg font-semibold">
        <span data-testid="home-needs-you-count">{count}</span> {needsYouLabel(count)}
      </p>
      <ul className="flex min-w-0 flex-1 flex-wrap gap-2">
        {waiting.map((i) => (
          <li key={i.id} className="rounded-full bg-white/70 px-2.5 py-1 text-xs">
            {chipTitle(i.title)}
          </li>
        ))}
      </ul>
      <Link to="/desk" className="rounded-control bg-neutral-900 px-3 py-1.5 text-sm font-medium text-white">
        Open Desk
      </Link>
    </section>
  );
}

export function CurrentProjectHero({
  project,
  progress,
}: {
  project: ProjectDto;
  progress: HomeSummary['projects'][number] | undefined;
}) {
  return (
    <section
      aria-label="Current project"
      data-testid="home-hero"
      className={`${card} flex items-center gap-4`}
    >
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold tracking-wide text-muted uppercase">{project.name}</p>
        <p className="truncate text-xl font-semibold">{progress?.phase?.name ?? project.name}</p>
        {progress && (
          <p className="text-sm text-muted">
            {progress.noneDone ? 'just started' : progress.phase ? `Phase ${progress.phase.number}` : ''}
          </p>
        )}
        <Link
          to={`/p/${project.key}/board`}
          className="mt-3 inline-block rounded-control bg-brand px-3 py-1.5 text-sm font-medium text-brand-fg"
        >
          Open project
        </Link>
      </div>
      {progress && (
        <div className="flex flex-col items-center text-center">
          <Ring done={progress.cardsDone} total={progress.cardsTotal} size={72} />
          <p className="mt-1 text-xs font-semibold text-muted">
            {progress.cardsDone}/{progress.cardsTotal} CARDS DONE
          </p>
        </div>
      )}
    </section>
  );
}

function Stat({ label, value, sub, to }: { label: string; value: string; sub: string; to?: string }) {
  const body = (
    <>
      <p className="text-xs text-muted">{label}</p>
      <p className="text-lg font-semibold">{value}</p>
      {sub && <p className="truncate text-xs text-muted">{sub}</p>}
    </>
  );
  return (
    <li className={card} data-testid="home-stat">
      {to ? <Link to={to}>{body}</Link> : body}
    </li>
  );
}

/** The four tiles with the spec's labels. */
export function HomeStats({ summary }: { summary: HomeSummary }) {
  const agents = agentsTile(summary.agents);
  const plan = aiPlanTile(summary.aiPlan);
  const computers = computersTile(summary.computers);
  const cards = cardsTile(summary.cardsDone);
  return (
    <ul aria-label="Stats" className="grid grid-cols-2 gap-3">
      <Stat label="Agents working" {...agents} />
      <Stat label="AI plan today" {...plan} />
      <Stat
        label="Computers"
        {...computers}
        {...(summary.computers.total === 0 ? { to: '/settings/computers' } : {})}
      />
      <Stat label="Cards done this week" {...cards} />
    </ul>
  );
}

function projectChip(p: ProjectDto, desk: DeskItemDto[], progress?: HomeSummary['projects'][number]) {
  const mine = desk.filter((i) => i.projectId === p.id && (i.attention ?? 'waiting') === 'waiting');
  const questions = mine.filter((i) => i.kind === 'question').length;
  if (questions > 0) return questions === 1 ? '1 question' : `${questions} questions`;
  if (mine.some((i) => i.kind === 'approval')) return 'Approve';
  if (progress?.noneDone) return 'Starting';
  return null;
}

export function HomeProjects({
  projects,
  progress,
  desk,
}: {
  projects: ProjectDto[];
  progress: HomeSummary['projects'] | undefined;
  desk: DeskItemDto[];
}) {
  return (
    <section aria-label="Projects" data-testid="home-projects" className={card}>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="font-semibold">Projects</h2>
        <Link to="/projects" className="text-sm text-brand-text">
          All
        </Link>
      </div>
      <ul className="divide-y divide-line">
        {projects.map((p) => {
          const pr = progress?.find((x) => x.projectId === p.id);
          const chip = projectChip(p, desk, pr);
          return (
            <li key={p.id} className="flex items-center gap-3 py-2">
              {pr && <Ring done={pr.cardsDone} total={pr.cardsTotal} size={32} />}
              <Link to={`/p/${p.key}/board`} className="min-w-0 flex-1">
                <p className="truncate font-medium">
                  {p.name} <span className="text-xs text-muted">{p.key}</span>
                </p>
                {pr?.phase && (
                  <p className="truncate text-xs text-muted">
                    Phase {pr.phase.number} · {pr.phase.name}
                  </p>
                )}
              </Link>
              {chip && <span className="rounded-full bg-sunken px-2 py-0.5 text-xs">{chip}</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function LiveNow({ live, working }: { live: HomeSummary['live']; working: number }) {
  return (
    <section aria-label="Live now" data-testid="home-live" className={card}>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="font-semibold">Live now</h2>
        {working > 0 && <span className="rounded-full bg-sunken px-2 py-0.5 text-xs">{working} working</span>}
      </div>
      {live.length === 0 ? (
        <p className="text-sm text-muted">{HOME_WORDS.nobodyWorkingLive}</p>
      ) : (
        <ul className="space-y-2">
          {live.map((s) => (
            <li key={s.shiftId} className="flex items-center gap-3">
              <AgentAvatar agentId={s.agentId} name={s.agentName} seed={s.avatarSeed} style={s.avatarStyle} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">
                  {s.card ? s.card.title : (HOME_WORDS.shiftKind[s.kind] ?? s.kind)}
                </p>
                <p className="truncate text-xs text-muted">
                  {s.card ? `${s.card.ref} · ` : ''}
                  {s.agentName} {stageVerb(s.stage)}
                </p>
              </div>
              {s.stage && <span className="rounded-full bg-sunken px-2 py-0.5 text-xs">{s.stage}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** w-01: an organization without a project. */
export function HomeEmpty() {
  const manager = useCanManageOrg();
  const ceoName = useCeoName();
  return (
    <section
      aria-label="Start"
      data-testid="home-empty"
      className={`${card} flex flex-col items-center gap-3 py-10 text-center`}
    >
      <Avatar name="G" size={48} />
      <h2 className="text-lg font-semibold">Your organization is empty, for now</h2>
      <p className="max-w-md text-sm text-muted">
        {withCeoName(
          'Tell Ada what you want to build. She plans it, hires the team and gets a first version running on your computer.',
          ceoName,
        )}
      </p>
      {manager && (
        <Link
          to={NEW_PROJECT_PATH}
          className="rounded-control bg-brand px-4 py-2 text-sm font-medium text-brand-fg"
        >
          Start your first project
        </Link>
      )}
    </section>
  );
}
