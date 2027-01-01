import type { ReactNode } from 'react';
import { createBrowserRouter, Navigate, useLocation, useParams } from 'react-router';
import { useInterests } from './api/queries/interests.ts';
import { useSetupChecklist } from './api/queries/setup.ts';
import { DevOnly } from './components/DevOnly.tsx';
import { RequireAuth } from './components/Layout.tsx';
import { PlatformShell } from './components/platform/PlatformShell.tsx';
import { PrReplayDetailPage } from './components/pull-requests/PrReplayDetailPage.tsx';
import { PrReplayPage } from './components/pull-requests/PrReplayPage.tsx';
import { PullRequests } from './components/pull-requests/PullRequestsPage.tsx';
import { RouteError } from './components/RouteError.tsx';
import { PageSkeleton } from './components/ui.tsx';
import { ext } from './extension/index.ts';
import { computersRedirect } from './lib/computers.ts';
import { RELEASES_PATH } from './lib/paths.ts';
import { AcceptInvite } from './pages/AcceptInvite.tsx';
import { Agents } from './pages/Agents.tsx';
import { AiPlans } from './pages/AiPlans.tsx';
import { Archive } from './pages/Archive.tsx';
import { Automations } from './pages/Automations.tsx';
import { AiSignIn } from './pages/ai-signin/AiSignIn.tsx';
import { Backlog } from './pages/Backlog.tsx';
import { Board } from './pages/Board.tsx';
import { BoardroomList } from './pages/Boardroom.tsx';
import { BoardroomSession } from './pages/BoardroomSession.tsx';
import { BuilderBenchmark } from './pages/BuilderBenchmark.tsx';
import { Capabilities } from './pages/Capabilities.tsx';
import { CardDetail } from './pages/CardDetail.tsx';
import { CardNew } from './pages/CardNew.tsx';
import { Ceo } from './pages/Ceo.tsx';
import { CeoChat } from './pages/CeoChat.tsx';
import { Chat } from './pages/Chat.tsx';
import { ConfirmReplyAddress } from './pages/ConfirmReplyAddress.tsx';
import { ConsultationDetail } from './pages/ConsultationDetail.tsx';
import CopyAccess from './pages/CopyAccess.tsx';
import { Costs } from './pages/Costs.tsx';
import { Desk } from './pages/Desk.tsx';
import { DeskActionConfirm } from './pages/DeskActionConfirm.tsx';
import { DiscoveryList } from './pages/Discovery.tsx';
import { DiscoverySession } from './pages/DiscoverySession.tsx';
import { DocumentsList, DocumentView } from './pages/Documents.tsx';
import { AppDraftPage } from './pages/describe-app/AppDraftPage.tsx';
import { DescribeApp } from './pages/describe-app/DescribeApp.tsx';
import { DeskHistory } from './pages/desk/DeskHistory.tsx';
import { ForgotPassword } from './pages/ForgotPassword.tsx';
import { FormBuilderPage } from './pages/FormBuilderPage.tsx';
import { Forms } from './pages/Forms.tsx';
import { Help, PlatformHelp } from './pages/Help.tsx';
import { Home } from './pages/Home.tsx';
import { IntakeNew, IntakeView } from './pages/Intake.tsx';
import { BatchView } from './pages/IntakeBatch.tsx';
import { Integrations, IntegrationsIndex } from './pages/Integrations.tsx';
import { InterestDetail } from './pages/InterestDetail.tsx';
import { Interests } from './pages/Interests.tsx';
import { JourneyDesigner } from './pages/JourneyDesigner.tsx';
import { JourneyInstance } from './pages/JourneyInstance.tsx';
import { Journeys } from './pages/Journeys.tsx';
import { Ledger } from './pages/Ledger.tsx';
import { Login } from './pages/Login.tsx';
import { Metrics } from './pages/Metrics.tsx';
import { NewProject } from './pages/new-project/NewProject.tsx';
import { SettingUp } from './pages/new-project/SettingUp.tsx';
import { OrgChartPage } from './pages/OrgChart.tsx';
import { OrgDesigner } from './pages/OrgDesigner.tsx';
import { OrgProviders } from './pages/OrgProviders.tsx';
import { OwnershipTransfer } from './pages/OwnershipTransfer.tsx';
import { Pair } from './pages/Pair.tsx';
import { PersonaChat } from './pages/PersonaChat.tsx';
import { Phase } from './pages/Phase.tsx';
import { PlatformTeamDesk } from './pages/PlatformTeamDesk.tsx';
import { ProjectEnvironments } from './pages/ProjectEnvironments.tsx';
import { ProjectSettings } from './pages/ProjectSettings.tsx';
import { Projects } from './pages/Projects.tsx';
import { PlatformAiPlans } from './pages/platform/PlatformAiPlans.tsx';
import { PlatformApiKeys } from './pages/platform/PlatformApiKeys.tsx';
import { PlatformAudit } from './pages/platform/PlatformAudit.tsx';
import { PlatformBlog } from './pages/platform/PlatformBlog.tsx';
import { PlatformBlogArticle } from './pages/platform/PlatformBlogArticle.tsx';
import { PlatformBlogPost } from './pages/platform/PlatformBlogPost.tsx';
import { PlatformInbound } from './pages/platform/PlatformInbound.tsx';
import { PlatformInvitations } from './pages/platform/PlatformInvitations.tsx';
import { PlatformOrgDetail } from './pages/platform/PlatformOrgDetail.tsx';
import { PlatformOrgs } from './pages/platform/PlatformOrgs.tsx';
import { PlatformRunners } from './pages/platform/PlatformRunners.tsx';
import { PlatformSecurity } from './pages/platform/PlatformSecurity.tsx';
import { PlatformTeam } from './pages/platform/PlatformTeam.tsx';
import { PlatformUsers } from './pages/platform/PlatformUsers.tsx';
import { ProjectAlias } from './pages/project/ProjectAlias.tsx';
import { ProjectOverview } from './pages/project/ProjectOverview.tsx';
import { ProjectStack } from './pages/project/ProjectStack.tsx';
import { ProjectWhereItRuns } from './pages/project/ProjectWhereItRuns.tsx';
import { RecoverTwoFactor } from './pages/RecoverTwoFactor.tsx';
import { Releases } from './pages/Releases.tsx';
import { ResearchTab } from './pages/ResearchTab.tsx';
import { ResetPassword } from './pages/ResetPassword.tsx';
import { Settings } from './pages/Settings.tsx';
import { SettingsTools } from './pages/SettingsTools.tsx';
import { SetupHub } from './pages/SetupHub.tsx';
import { SetupInvolvement } from './pages/SetupInvolvement.tsx';
import { StartDevices } from './pages/StartDevices.tsx';
import { Devices } from './pages/settings/Devices.tsx';
import { SettingsAda } from './pages/settings/SettingsAda.tsx';
import { SettingsComputers } from './pages/settings/SettingsComputers.tsx';
import { SettingsLayout } from './pages/settings/SettingsLayout.tsx';
import { SettingsOverview } from './pages/settings/SettingsOverview.tsx';
import { SettingsAi, SettingsCode, SettingsMore, SettingsOrg } from './pages/settings/SettingsSections.tsx';
import { Team } from './pages/Team.tsx';
import { Vaults } from './pages/Vaults.tsx';
import { WorkflowBuilderPage } from './pages/WorkflowBuilderPage.tsx';
import { WorkstationApprovals } from './pages/WorkstationApprovals.tsx';
import { WorkstationDevopsLog } from './pages/WorkstationDevopsLog.tsx';

/**
 * `/`: a person who was never shown the setup and whose organization has no project goes to the setup hub once
 * (the hub's `landOnStart`, kept per person on the server); everyone else gets Home.
 */
export function RootRedirect({ children }: { children?: ReactNode }) {
  const setup = useSetupChecklist();
  if (setup.isPending) return <PageSkeleton label="Loading" />;
  if (setup.data?.hub?.landOnStart) return <Navigate to="/start" replace />;
  return <>{children ?? <Home />}</>;
}

/**
 * The old per-project pages of a feed project (`/p/KEY/feed`, and the board of its hidden project) now live on the
 * interest behind the key; any other key goes to the projects page.
 */
/** An old in-app address of the Releases page (`/releases`, `/deploys`): same query and hash at the new path. */
function ToDeliveryReleases() {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: RELEASES_PATH, search, hash }} replace />;
}

/** An old address of the Computers page (`/workstations…`): the same computer and sub-page under Settings > Computers. */
function ToComputers() {
  const { pathname, search, hash } = useLocation();
  return <Navigate to={computersRedirect(pathname, search, hash)} replace />;
}

function InterestRedirect({ tab }: { tab?: string }) {
  const { projectKey = '' } = useParams();
  const list = useInterests();
  const archived = useInterests({ archived: true });
  if (list.isPending || archived.isPending) return <PageSkeleton label="Loading" />;
  const found = [...(list.data?.interests ?? []), ...(archived.data?.interests ?? [])].find(
    (i) => i.projectKey === projectKey,
  );
  return <Navigate to={found ? `/interests/${found.id}${tab ? `?tab=${tab}` : ''}` : '/projects'} replace />;
}

export const routes = [
  { path: '/login', element: <Login />, errorElement: <RouteError /> },
  ...(ext.publicRoutes ?? []).map((r) => ({ errorElement: <RouteError />, ...r })),
  { path: '/forgot-password', element: <ForgotPassword />, errorElement: <RouteError /> },
  { path: '/reset-password/:token', element: <ResetPassword />, errorElement: <RouteError /> },
  // R17-2: the mailed "Lost your authenticator?" link (the token is in the fragment)
  { path: '/recover-2fa', element: <RecoverTwoFactor />, errorElement: <RouteError /> },
  // C4: a phone opening the code shown on the computer (the token is in the fragment)
  { path: '/pair', element: <Pair />, errorElement: <RouteError /> },
  { path: '/invite/:token', element: <AcceptInvite />, errorElement: <RouteError /> },
  // the link mailed to a new reply address of the organization (no sign-in: the token is the proof)
  { path: '/confirm-reply-address', element: <ConfirmReplyAddress />, errorElement: <RouteError /> },
  // S-B1: the page a notification button opens; it signs the person in first and applies nothing until they press the button
  { path: '/m/desk/:token', element: <DeskActionConfirm />, errorElement: <RouteError /> },
  {
    element: <RequireAuth />,
    errorElement: <RouteError />,
    children: [
      { path: '/', element: <RootRedirect /> },
      { path: '/home', element: <Navigate to="/" replace /> },
      ...(ext.gatePath ? [{ path: ext.gatePath, element: null }] : []),
      ...(ext.appRoutes ?? []),
      { path: '/p/:projectKey', element: <ProjectOverview /> },
      { path: '/p/:projectKey/board', element: <Board /> },
      { path: '/p/:projectKey/stack', element: <ProjectStack /> },
      { path: '/p/:projectKey/where-it-runs', element: <ProjectWhereItRuns /> },
      { path: '/p/:projectKey/overview', element: <ProjectAlias to="" /> },
      { path: '/p/:projectKey/setup', element: <ProjectAlias to="stack" /> },
      { path: '/p/:projectKey/env', element: <ProjectAlias to="where-it-runs" /> },
      { path: '/project/:projectKey', element: <ProjectAlias to="" /> },
      { path: '/project/:projectKey/:tab', element: <ProjectAlias /> },
      { path: '/p/:projectKey/archive', element: <Archive /> },
      { path: '/p/:projectKey/backlog', element: <Backlog /> },
      { path: '/p/:projectKey/pull-requests', element: <PullRequests /> },
      { path: '/p/:projectKey/pull-requests/replay', element: <PrReplayPage /> },
      { path: '/p/:projectKey/pull-requests/replay/:replayId', element: <PrReplayDetailPage /> },
      { path: '/p/:projectKey/feed', element: <InterestRedirect tab="digest" /> },
      { path: '/p/:projectKey/research', element: <ResearchTab /> },
      { path: '/p/:projectKey/phases/:number', element: <Phase /> },
      {
        path: '/p/:projectKey/environments',
        element: (
          <DevOnly>
            <ProjectEnvironments />
          </DevOnly>
        ),
      },
      { path: '/automations', element: <Automations /> },
      { path: '/forms', element: <Forms /> },
      { path: '/forms/:id', element: <FormBuilderPage /> },
      { path: '/journeys', element: <Journeys /> },
      { path: '/journeys/instances/:id', element: <JourneyInstance /> },
      { path: '/journeys/:id', element: <JourneyDesigner /> },
      { path: '/schedules', element: <Navigate to="/automations" replace /> },
      { path: '/interests', element: <Interests /> },
      { path: '/interests/:id', element: <InterestDetail /> },
      { path: '/cards/new', element: <CardNew /> },
      { path: '/cards/:ref', element: <CardDetail /> },
      { path: '/projects', element: <Projects /> },
      { path: '/apps/describe', element: <DescribeApp /> },
      { path: '/apps/describe/:id', element: <AppDraftPage /> },
      { path: '/new', element: <NewProject /> },
      { path: '/new/:jobId', element: <SettingUp /> },
      { path: '/projects/:id/settings', element: <ProjectSettings /> },
      { path: '/team', element: <Team /> },
      { path: '/agents', element: <Agents /> },
      { path: '/hr', element: <Agents /> },
      { path: '/metrics', element: <Metrics /> },
      { path: '/org', element: <OrgDesigner /> },
      { path: '/org/workflows/:draftId', element: <WorkflowBuilderPage /> },
      { path: '/org-chart', element: <OrgChartPage /> },
      { path: '/org/ceo', element: <Ceo /> },
      { path: '/costs', element: <Costs /> },
      { path: '/costs/benchmark', element: <BuilderBenchmark /> },
      // old addresses of the Computers page (bookmarks, e-mails already sent, older desktop apps)
      { path: '/workstations', element: <ToComputers /> },
      { path: '/workstations/*', element: <ToComputers /> },
      { path: '/settings/computers/:id/devops-log', element: <WorkstationDevopsLog /> },
      { path: '/settings/computers/:id/integrations', element: <Integrations /> },
      { path: '/settings/computers/:id/approvals', element: <WorkstationApprovals /> },
      { path: '/integrations', element: <IntegrationsIndex /> },
      { path: '/start/ai', element: <AiSignIn /> },
      { path: '/ai/plans', element: <AiPlans /> },
      {
        path: '/settings',
        element: <SettingsLayout />,
        children: [
          { index: true, element: <SettingsOverview /> },
          { path: '/settings/computers', element: <SettingsComputers /> },
          { path: '/settings/ai', element: <SettingsAi /> },
          { path: '/settings/code', element: <SettingsCode /> },
          { path: '/settings/tools', element: <SettingsTools /> },
          { path: '/settings/devices', element: <Devices /> },
          { path: '/settings/ada', element: <SettingsAda /> },
          { path: '/settings/org', element: <SettingsOrg /> },
          { path: '/settings/account', element: <Settings /> },
          { path: '/settings/more', element: <SettingsMore /> },
        ],
      },
      { path: '/settings/vaults', element: <Vaults /> },
      { path: '/start/devices', element: <StartDevices /> },
      { path: '/settings/capabilities', element: <Capabilities /> },
      { path: '/persona-chats/:id', element: <PersonaChat /> },
      { path: '/settings/providers', element: <OrgProviders /> },
      // R17-3: the Owner's consent page for an ownership transfer support asked for
      { path: '/org-transfer/:id', element: <OwnershipTransfer /> },
      { path: '/admin', element: <Navigate to="/settings/org" replace /> },
      { path: '/desk', element: <Desk /> },
      { path: '/desk/history', element: <DeskHistory /> },
      { path: '/desk/:id', element: <Desk /> },
      {
        path: RELEASES_PATH,
        element: (
          <DevOnly>
            <Releases />
          </DevOnly>
        ),
      },
      // The old in-app addresses lead to the new one (the query and hash are kept: `?tab=waiting`).
      { path: '/releases', element: <ToDeliveryReleases /> },
      { path: '/deploys', element: <ToDeliveryReleases /> },
      { path: '/platform-team', element: <PlatformTeamDesk /> },
      { path: '/help', element: <Help /> },
      { path: '/help/glossary', element: <Help /> },
      { path: '/help/blog', element: <Help /> },
      { path: '/help/blog/:slug', element: <Help /> },
      { path: '/help/:slug', element: <Help /> },
      { path: '/ledger', element: <Ledger /> },
      { path: '/consultations/:id', element: <ConsultationDetail /> },
      { path: '/chat/:threadId', element: <Chat /> },
      { path: '/ceo-chat', element: <CeoChat /> },
      { path: '/ceo-chat/:threadId', element: <CeoChat /> },
      { path: '/discovery', element: <DiscoveryList /> },
      { path: '/discovery/:id', element: <DiscoverySession /> },
      { path: '/boardroom', element: <BoardroomList /> },
      { path: '/boardroom/:id', element: <BoardroomSession /> },
      { path: '/documents', element: <DocumentsList /> },
      { path: '/documents/:id', element: <DocumentView /> },
      { path: '/intake', element: <IntakeNew /> },
      { path: '/intake/batches/:id', element: <BatchView /> },
      { path: '/intake/:id', element: <IntakeView /> },
    ],
  },
  // The setup hub: signed in, but in its own first-run frame (no shell).
  {
    element: <RequireAuth bare />,
    errorElement: <RouteError />,
    children: [
      { path: '/start', element: <SetupHub /> },
      { path: '/start/involvement', element: <SetupInvolvement /> },
      { path: '/copy-access', element: <CopyAccess /> },
    ],
  },
  {
    element: <RequireAuth platform />,
    errorElement: <RouteError />,
    children: [
      {
        element: <PlatformShell />,
        children: [
          { path: '/platform', element: <PlatformOrgs /> },
          ...(ext.platformRoutes ?? []),
          { path: '/platform/orgs/:id', element: <PlatformOrgDetail /> },
          { path: '/platform/invitations', element: <PlatformInvitations /> },
          { path: '/platform/users', element: <PlatformUsers /> },
          { path: '/platform/blog', element: <PlatformBlog /> },
          { path: '/platform/blog/new', element: <PlatformBlogArticle /> },
          { path: '/platform/blog/:id', element: <PlatformBlogPost /> },
          { path: '/platform/api-keys', element: <PlatformApiKeys /> },
          { path: '/platform/runners', element: <PlatformRunners /> },
          { path: '/platform/security', element: <PlatformSecurity /> },
          { path: '/platform/ai-plans', element: <PlatformAiPlans /> },
          { path: '/platform/team', element: <PlatformTeam /> },
          { path: '/platform/inbound', element: <PlatformInbound /> },
          { path: '/platform/audit', element: <PlatformAudit /> },
          { path: '/platform/help', element: <PlatformHelp /> },
          { path: '/platform/help/glossary', element: <PlatformHelp /> },
          { path: '/platform/help/blog', element: <PlatformHelp /> },
          { path: '/platform/help/blog/:slug', element: <PlatformHelp /> },
          { path: '/platform/help/:slug', element: <PlatformHelp /> },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
];

export const createRouter = () => createBrowserRouter(routes);
