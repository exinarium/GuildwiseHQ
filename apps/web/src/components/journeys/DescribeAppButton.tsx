import { canDescribeApp } from '@aom/shared';
import { Sparkles } from 'lucide-react';
import { useNavigate } from 'react-router';
import { useMe } from '../../api/queries/auth.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { W } from '../../pages/describe-app/words.ts';
import { Button } from '../ui.tsx';

/** "Describe an app" in a page header. Only members who may make a form and a journey see it. */
export function DescribeAppButton({ projectId }: { projectId?: string }) {
  const me = useMe();
  const projects = useProjects();
  const navigate = useNavigate();
  const orgRole = me.data?.activeOrg?.role ?? null;
  const owned = (projects.data ?? []).filter((p) => p.myRole === 'owner');
  if (!canDescribeApp({ orgRole, projectRole: owned.length ? 'owner' : null })) return null;
  const to = projectId && owned.some((p) => p.id === projectId) ? `?project=${projectId}` : '';
  return (
    <Button variant="secondary" onClick={() => navigate(`/apps/describe${to}`)} data-testid="describe-app">
      <Sparkles aria-hidden="true" className="size-4" />
      {W.button}
    </Button>
  );
}
