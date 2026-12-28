import { useSearchParams } from 'react-router';
import { useWorkstations } from '../../api/queries/workstations.ts';
import { GitHubAccessSummary } from '../../components/github/GitHubAccessSummary.tsx';
import { SECTION_WORDS as S } from '../../components/health/words.ts';
import { MorePagesPanel } from '../../components/settings/MorePagesPanel.tsx';
import { ButtonLink, PageHeader } from '../../components/ui.tsx';
import { githubConnectionOf } from '../../lib/integrations.ts';
import { OrgSettings } from '../OrgSettings.tsx';

/** A section's drawn title, subtitle and button over today's screen (the drawn bodies come with their own work). */
function Frame({
  title,
  sub,
  action,
  children,
}: {
  title: string;
  sub: string;
  action?: { label: string; to: string };
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={title}
        sub={sub}
        actions={
          action && (
            <ButtonLink to={action.to} variant="primary">
              {action.label}
            </ButtonLink>
          )
        }
      />
      {children}
    </div>
  );
}

function Today({ text, to, label }: { text: string; to: string; label: string }) {
  return (
    <div className="rounded-[10px] border border-line p-4 text-sm">
      <p className="text-subtle">{text}</p>
      <ButtonLink to={to} className="mt-3">
        {label}
      </ButtonLink>
    </div>
  );
}

/** s-05 */
export function SettingsAi() {
  return (
    <Frame title={S.aiTitle} sub={S.aiSub} action={{ label: S.aiAdd, to: '/start/ai' }}>
      <Today text={S.aiBody} to="/settings/computers" label={S.openComputers} />
    </Frame>
  );
}

/** s-06: each computer's GitHub sign-in with its answers; today's connect line when none is signed in. */
export function SettingsCode() {
  const [search] = useSearchParams();
  const ws = useWorkstations();
  const github = (ws.data ?? []).flatMap((w) => {
    const c = githubConnectionOf(w);
    return c?.state === 'connected' && c.access ? [{ w, c }] : [];
  });
  return (
    <Frame title={S.codeTitle} sub={S.codeSub}>
      {github.length === 0 ? (
        <Today text={S.codeBody} to="/integrations" label={S.codeConnect} />
      ) : (
        github.map(({ w, c }) => (
          <GitHubAccessSummary key={w.id} w={w} c={c} initialOpen={search.get('github') === w.id} />
        ))
      )}
    </Frame>
  );
}

/** s-09: today's organization settings under the drawn header (one header, not two). */
export function SettingsOrg() {
  return (
    <Frame title={S.orgTitle} sub={S.orgSub}>
      <OrgSettings framed />
    </Frame>
  );
}

/** The pages that left the main menu (not drawn). */
export function SettingsMore() {
  return <MorePagesPanel />;
}
