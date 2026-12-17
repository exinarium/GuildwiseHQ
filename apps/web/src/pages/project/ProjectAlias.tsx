import { Navigate, useLocation, useParams } from 'react-router';

const TAB_OF: Record<string, string> = {
  overview: '',
  board: 'board',
  setup: 'stack',
  stack: 'stack',
  env: 'where-it-runs',
  'where-it-runs': 'where-it-runs',
};

/** The design's addresses (`/project/KEY/env`, `/p/KEY/setup`, ...) lead to the app's own tab addresses. */
export function ProjectAlias({ to }: { to?: string }) {
  const { projectKey = '', tab = '' } = useParams();
  const { search, hash } = useLocation();
  const target = to ?? TAB_OF[tab] ?? '';
  return <Navigate to={`/p/${projectKey}${target ? `/${target}` : ''}${search}${hash}`} replace />;
}
