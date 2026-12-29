import {
  INVOLVEMENT_PAGE_SUB,
  INVOLVEMENT_PAGE_TITLE,
  withCeoName,
  INVOLVEMENT_EXTRA as X,
} from '@aom/shared';
import { UserCog } from 'lucide-react';
import { InvolvementTab } from '../../components/ceo/InvolvementTab.tsx';
import { useCeoName } from '../../components/ceo/useCeoName.ts';
import { ButtonLink, EmptyState, PageHeader, PageSkeleton } from '../../components/ui.tsx';
import { useActiveOrgRole } from '../../lib/orgRole.ts';

/**
 * Settings > Ada (GW2-07 8.2, board inv-03). Owners change it, admins read it, members have no access (GW2-06 ada-17 and
 * ada-18): for a member the policy is never fetched.
 */
export function SettingsAda() {
  const role = useActiveOrgRole();
  const ceoName = useCeoName();
  const n = (s: string) => withCeoName(s, ceoName);
  return (
    <div className="mx-auto max-w-3xl space-y-4" data-testid="settings-ada">
      <PageHeader title={n(INVOLVEMENT_PAGE_TITLE)} sub={n(INVOLVEMENT_PAGE_SUB)} />
      {role === null ? (
        <PageSkeleton label="Loading" />
      ) : role === 'member' ? (
        <EmptyState
          icon={UserCog}
          title={n(X.memberTitle)}
          description={n(X.memberLine)}
          action={<ButtonLink to="/settings">{n(X.memberBack)}</ButtonLink>}
        />
      ) : (
        <InvolvementTab />
      )}
    </div>
  );
}
