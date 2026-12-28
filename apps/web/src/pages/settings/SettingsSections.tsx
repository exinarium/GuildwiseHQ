import { SECTION_WORDS as S } from '../../components/health/words.ts';
import { AiAccounts } from '../../components/settings/AiAccounts.tsx';
import { CodeHosting } from '../../components/settings/CodeHosting.tsx';
import { MorePagesPanel } from '../../components/settings/MorePagesPanel.tsx';
import { ButtonLink, PageHeader } from '../../components/ui.tsx';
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

/** s-05 */
export function SettingsAi() {
  return (
    <Frame title={S.aiTitle} sub={S.aiSub} action={{ label: S.aiAdd, to: '/start/ai' }}>
      <AiAccounts />
    </Frame>
  );
}

/** s-06 */
export function SettingsCode() {
  return (
    <Frame title={S.codeTitle} sub={S.codeSub}>
      <CodeHosting />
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
