import { Link } from 'react-router';
import { useMe } from '../api/queries/auth.ts';
import { useProjects } from '../api/queries/projects.ts';
import { FinishSetupCard } from '../components/setup/FinishSetupCard.tsx';
import { ButtonLink, EmptyState, ListSkeleton } from '../components/ui.tsx';
import { useCanManageOrg } from '../lib/orgRole.ts';
import { usePageTitle } from '../lib/usePageTitle.ts';

export function greeting(now: Date): string {
  const h = now.getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

/** `/home` (board w-01): the day's greeting, the "Finish setting up" card while setup is open, and the projects. */
export function Home() {
  usePageTitle('Home');
  const me = useMe();
  const projects = useProjects();
  const manager = useCanManageOrg();
  const now = new Date();
  const first = (me.data?.user.displayName ?? '').trim().split(/\s+/)[0] ?? '';
  const date = now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  const list = projects.data ?? [];
  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      <div>
        <p className="text-xs font-semibold tracking-wide text-subtle uppercase">{date}</p>
        <h1 className="text-2xl font-semibold tracking-tight text-fg">
          {greeting(now)}
          {first ? `, ${first}` : ''}
        </h1>
      </div>
      <FinishSetupCard />
      {projects.isPending ? (
        <ListSkeleton />
      ) : list.length === 0 ? (
        <EmptyState
          title="Your organization is empty, for now"
          description="Tell Ada what you want to build. She plans it, hires the team and gets a first version running on your computer."
          action={
            manager ? (
              <ButtonLink to="/projects?new=1" variant="primary">
                Start your first project
              </ButtonLink>
            ) : undefined
          }
        />
      ) : (
        <ul
          className="divide-y divide-line rounded-card border border-line bg-surface"
          data-testid="home-projects"
        >
          {list.map((p) => (
            <li key={p.id}>
              <Link to={`/p/${p.key}/board`} className="block px-4 py-3 text-fg hover:bg-sunken">
                {p.name}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
