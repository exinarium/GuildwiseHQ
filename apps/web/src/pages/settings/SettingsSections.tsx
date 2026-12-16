import { SECTION_WORDS as S } from '../../components/health/words.ts';
import { MorePagesPanel } from '../../components/settings/MorePagesPanel.tsx';
import { NotificationSettings } from '../../components/settings/NotificationSettings.tsx';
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
    <Frame title={S.aiTitle} sub={S.aiSub} action={{ label: S.aiAdd, to: '/workstations' }}>
      <Today text={S.aiBody} to="/workstations" label={S.openComputers} />
    </Frame>
  );
}

/** s-06 */
export function SettingsCode() {
  return (
    <Frame title={S.codeTitle} sub={S.codeSub}>
      <Today text={S.codeBody} to="/integrations" label={S.codeConnect} />
    </Frame>
  );
}

/** s-07 */
export function SettingsTools() {
  return (
    <Frame title={S.toolsTitle} sub={S.toolsSub}>
      <Today text={S.toolsBody} to="/workstations" label={S.openComputers} />
    </Frame>
  );
}

/** s-08 */
export function SettingsDevices() {
  return (
    <Frame title={S.devicesTitle} sub={S.devicesSub}>
      <NotificationSettings />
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
