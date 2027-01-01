import { useSearchParams } from 'react-router';
import { useMe } from '../api/queries/auth.ts';
import { useOrgDevopsLog, useOrgMaintenance } from '../api/queries/leastPrivilege.ts';
import { useOrg } from '../api/queries/orgs.ts';
import { DevopsCommandLog } from '../components/DevopsCommandLog.tsx';
import { ApiKeysTab } from '../components/orgsettings/ApiKeysTab.tsx';
import { AppsTab } from '../components/orgsettings/AppsTab.tsx';
import { AuditTab } from '../components/orgsettings/AuditTab.tsx';
import { ConsultationsAudit } from '../components/orgsettings/ConsultationsAudit.tsx';
import { GeneralTab } from '../components/orgsettings/GeneralTab.tsx';
import { GuestsTab } from '../components/orgsettings/GuestsTab.tsx';
import { InvitationsTab } from '../components/orgsettings/InvitationsTab.tsx';
import { MailInboxTab } from '../components/orgsettings/MailInboxTab.tsx';
import { MaintenanceComputers } from '../components/orgsettings/MaintenanceComputers.tsx';
import { MembersTab } from '../components/orgsettings/MembersTab.tsx';
import { PlanTab } from '../components/orgsettings/PlanTab.tsx';
import { ProjectLinksTab } from '../components/orgsettings/ProjectLinksTab.tsx';
import { RelayTab } from '../components/orgsettings/RelayTab.tsx';
import { ReplyAddressCard } from '../components/orgsettings/ReplyAddressCard.tsx';
import { StorageTab } from '../components/orgsettings/StorageTab.tsx';
import { WebhooksTab } from '../components/orgsettings/WebhooksTab.tsx';
import { panelId, tabId } from '../components/ui/Tabs.tsx';
import { EmptyState, ErrorBox, PageHeader, PageSkeleton, Tabs } from '../components/ui.tsx';
import { ext } from '../extension/index.ts';
import { OrgProvidersBody } from './OrgProviders.tsx';

type TabId =
  | 'general'
  | 'members'
  | 'invitations'
  | 'guests'
  | 'mail'
  | 'links'
  | 'providers'
  | 'plan'
  | 'audit'
  | 'relay'
  | 'storage'
  | 'apps'
  | (string & {});

/** `/settings/org`: General, Members, Invitations, Guests, Plan & limits (docs/design/organizations.md section 11.2). */
export function OrgSettings({ framed = false }: { framed?: boolean } = {}) {
  const me = useMe();
  const org = useOrg(!!me.data?.activeOrg);
  const [params, setParams] = useSearchParams();
  const role = me.data?.activeOrg?.role;
  const manager = role === 'owner' || role === 'admin';
  const tabs = [
    { id: 'general', label: 'General' },
    { id: 'members', label: 'Members' },
    { id: 'relay', label: 'Inbound webhooks' },
    { id: 'storage', label: 'Storage' },
    { id: 'apps', label: 'Automated apps' },
    ...(manager
      ? [
          { id: 'invitations', label: 'Invitations' },
          { id: 'guests', label: 'Guests' },
          { id: 'mail', label: 'E-mail inbox' },
          { id: 'links', label: 'Project links' },
          { id: 'providers', label: 'Model providers' },
          { id: 'api-keys', label: 'API keys' },
          { id: 'webhooks', label: 'Outgoing webhooks' },
          { id: 'plan', label: 'Plan & limits' },
          { id: 'audit', label: 'Audit log' },
        ]
      : []),
    // R17-4: the DevOps command log belongs to the Owner (the platform sees counts only)
    ...(role === 'owner' ? [{ id: 'devops', label: 'DevOps commands' }] : []),
    // tabs of the extension (the hosted build's Billing): Owner and Admins unless the extension says otherwise
    ...(ext.orgSettingsTabs ?? [])
      .filter((t) =>
        (t.roles ?? ['owner', 'admin']).includes((role ?? 'member') as 'owner' | 'admin' | 'member'),
      )
      .map((t) => ({ id: t.id, label: t.label })),
  ];
  const wanted = (params.get('tab') ?? 'general') as TabId;
  const tab = tabs.some((t) => t.id === wanted) ? wanted : 'general';

  if (!me.data?.activeOrg)
    return (
      <EmptyState
        title="You do not belong to an organization"
        description="Ask an Owner or Admin for an invitation, or ask your platform administrator to set one up for you."
      />
    );
  if (org.isPending) return <PageSkeleton label="Loading organization" />;
  if (!org.data) return <ErrorBox error={org.error} />;
  const whoLine = `${org.data.name} · you are ${role === 'admin' ? 'an Admin' : role === 'owner' ? 'the Owner' : 'a Member'}`;

  return (
    <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col">
      {framed ? (
        // inside Settings, the section frame already shows the "Organization" header
        <p className="mb-3 text-sm text-subtle" data-testid="org-who">
          {whoLine}
        </p>
      ) : (
        <PageHeader title="Organization" sub={whoLine} />
      )}
      <Tabs
        label="Organization settings"
        prefix="org"
        tabs={tabs}
        value={tab}
        onChange={(id) => setParams(id === 'general' ? {} : { tab: id }, { replace: true })}
      />
      <div role="tabpanel" id={panelId('org', tab)} aria-labelledby={tabId('org', tab)}>
        {tab === 'general' && <GeneralTab org={org.data} userId={me.data.user.id} />}
        {tab === 'general' && manager && <ReplyAddressCard />}
        {tab === 'members' && role && <MembersTab me={{ userId: me.data.user.id, role }} />}
        {tab === 'relay' && <RelayTab canManage={manager} />}
        {tab === 'storage' && <StorageTab canManage={manager} />}
        {tab === 'apps' && <AppsTab />}
        {tab === 'invitations' && manager && role && (
          <InvitationsTab role={role === 'owner' ? 'owner' : 'admin'} />
        )}
        {tab === 'guests' && manager && <GuestsTab />}
        {tab === 'mail' && manager && role && <MailInboxTab orgRole={role === 'owner' ? 'owner' : 'admin'} />}
        {tab === 'links' && manager && <ProjectLinksTab />}
        {tab === 'providers' && manager && <OrgProvidersBody />}
        {tab === 'api-keys' && manager && <ApiKeysTab canCreate={role === 'owner'} />}
        {tab === 'webhooks' && manager && <WebhooksTab />}
        {tab === 'plan' && manager && <PlanTab org={org.data} />}
        {tab === 'audit' && manager && (
          <>
            <ConsultationsAudit />
            <AuditTab />
          </>
        )}
        {tab === 'devops' && role === 'owner' && <OrgDevopsLogTab />}
        {ext.orgSettingsTabs?.map((t) => (tab === t.id ? <t.Component key={t.id} /> : null))}
      </div>
    </div>
  );
}

/** The Owner's DevOps command log: the commands of this organization's DevOps shifts on every workstation (R17-4). */
function OrgDevopsLogTab() {
  const log = useOrgDevopsLog();
  const maintenance = useOrgMaintenance();
  return (
    <>
      <MaintenanceComputers query={maintenance} />
      <DevopsCommandLog
        title="DevOps commands"
        intro="Every shell command your DevOps engineers ran in this organization's shifts, and the ones the Guildwise app refused. Only you, the Owner, see this log; Guildwise support sees counts only."
        query={log}
      />
    </>
  );
}
