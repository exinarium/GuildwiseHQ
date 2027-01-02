import { useRunPlanOverview } from '../../api/queries/run-plan.ts';
import { PortVariablesNote } from '../runs/PortVariablesNote.tsx';
import { RunSettingsTechnical } from '../runs/RunSettingsTechnical.tsx';
import { RunStepsCard } from '../runs/RunStepsCard.tsx';
import { Badge, Disclosure, Spinner } from '../ui.tsx';
import { Section } from './Section.tsx';

/**
 * Your app: how to start it (docs/design/environments-ux.md 5.1). The start steps are the one shared dependency of the test
 * copies and of the environments on this computer that do not already run; the card is the existing run-steps editor in a new
 * frame, and the free-text notes for DevOps sit behind "technical details".
 */
export function YourAppCard({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const o = useRunPlanOverview(projectId).data;
  const plan = o?.projectPlan?.plan;
  if (!o) return <Spinner label="Loading the start steps" />;
  const failed = o?.lastStart?.state === 'failed';
  const chip = o?.scan ? (
    <Badge tone="blue">Looking</Badge>
  ) : o?.proposal?.proposal.run ? (
    <Badge tone="amber">Suggestion waiting</Badge>
  ) : !plan ? (
    <Badge tone="neutral" data-testid="your-app-chip">
      Needs steps
    </Badge>
  ) : failed ? (
    <Badge tone="red" data-testid="your-app-chip">
      Last start failed
    </Badge>
  ) : (
    <Badge tone="green" data-testid="your-app-chip">
      Ready
    </Badge>
  );
  return (
    <Section
      id="start-steps"
      testId="your-app"
      title="Your app: how to start it"
      sub="Test copies of cards and environments on this computer that do not already run use these steps."
      chip={chip}
      collapsible={!!plan && !o.proposal && !o.scan}
    >
      <RunStepsCard projectId={projectId} canEdit={canEdit} />
      {plan && <PortVariablesNote services={plan.services} />}
      <Disclosure
        summary="Running two copies side by side"
        className="border-t border-line pt-3"
        data-testid="your-app-side-by-side"
      >
        <div className="space-y-2 text-sm text-muted">
          <p>
            To run a test copy next to the one already on ports 4600 and 5173, give the server part the port
            variable <code>AOM_PORT</code> and the website part the port variable <code>AOM_WEB_PORT</code>.
            On the website part, set <code>{'API_PROXY_TARGET=http://127.0.0.1:${server.port}'}</code> and{' '}
            <code>API_PROXY_REWRITE_ORIGIN=true</code>.
          </p>
          <p>
            Why: names starting with <code>AOM_</code> are kept for the computer and cannot be set in a
            step&apos;s settings, and an env file cannot hold the port of each copy. The website then sends
            the app&apos;s requests to that copy&apos;s server as if they came from the server&apos;s own
            address, which the server accepts only while it runs in development mode (the usual &quot;start
            the server&quot; step), never on a production server.
          </p>
          <p>
            Open the second copy in a private window or another browser profile: the copies share sign-in
            cookies on <code>localhost</code>.
          </p>
        </div>
      </Disclosure>
      <Disclosure
        summary="Notes for DevOps (technical details)"
        className="border-t border-line pt-3"
        id="run-technical"
        data-testid="run-technical"
      >
        <RunSettingsTechnical projectId={projectId} canEdit={canEdit} />
      </Disclosure>
    </Section>
  );
}
