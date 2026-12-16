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
    <Frame
      title="AI accounts"
      sub="The plans your agents think with. Sign-ins stay on your computers."
      action={{ label: 'Add an AI account', to: '/workstations' }}
    >
      <Today
        text="Each computer signs in to its AI on the computer itself."
        to="/workstations"
        label="Open Computers"
      />
    </Frame>
  );
}

/** s-06 */
export function SettingsCode() {
  return (
    <Frame title="Code hosting" sub="Where your repositories live and how your team reaches them.">
      <Today text="Sign in once. No keys to make." to="/integrations" label="Connect GitHub" />
    </Frame>
  );
}

/** s-07 */
export function SettingsTools() {
  return (
    <Frame
      title="Tools"
      sub="What is installed for your agents, and who may install more. You do not install anything yourself."
    >
      <Today
        text="Tools are installed when a project needs them, inside the agents’ private space."
        to="/workstations"
        label="Open Computers"
      />
    </Frame>
  );
}

/** s-08 */
export function SettingsDevices() {
  return (
    <Frame title="Phones and watches" sub="Where decisions reach you, and what each device may decide.">
      <NotificationSettings />
    </Frame>
  );
}

/** s-09 */
export function SettingsOrg() {
  return (
    <Frame title="Organization" sub="Name, people and what leaves your computer.">
      <OrgSettings />
    </Frame>
  );
}

/** The pages that left the main menu (not drawn). */
export function SettingsMore() {
  return <MorePagesPanel />;
}
