import { INTEGRATION_KINDS, integrationKind, runnerCliPrefix } from '@aom/shared';
import { useEffect } from 'react';
import { Navigate, useLocation, useParams, useSearchParams } from 'react-router';
import { useAiRuntimes } from '../api/queries/ai-runtimes.ts';
import { useMe } from '../api/queries/auth.ts';
import { useIntegrationWorkstations, useWorkstationIntegrations } from '../api/queries/integrations.ts';
import { ConnectAnother } from '../components/integrations/ConnectAnother.tsx';
import { IntegrationTile } from '../components/integrations/IntegrationTile.tsx';
import { McpSignInList } from '../components/integrations/McpSignInList.tsx';
import { WorkstationChooser } from '../components/integrations/WorkstationChooser.tsx';
import { SetupLivesIn } from '../components/settings/SetupLivesIn.tsx';
import { aiSetupFacts, codeSetupFacts } from '../components/settings/setup-facts.ts';
import { Callout, ConnectionDot, EmptyState, ErrorBox, ListSkeleton, PageHeader } from '../components/ui.tsx';
import {
  type RunnerCliSource,
  RunnerCommand,
  useWorkstationCli,
} from '../components/workstations/RunnerCommand.tsx';
import {
  GROUPS,
  instancesOf,
  type PageCtx,
  parseFocus,
  readLastWorkstation,
  runnerCanWeb,
  writeLastWorkstation,
} from '../lib/integrations.ts';
import { legacySetupTarget } from '../lib/service-home.ts';

/**
 * `/integrations`: the one workstation goes straight to its page; with several, a chooser (the last choice remembered).
 * An old address for a code host or an AI account goes to its Settings page.
 */
export function IntegrationsIndex() {
  const list = useIntegrationWorkstations();
  const me = useMe();
  const [sp] = useSearchParams();
  const { hash } = useLocation();
  const userId = me.data?.user.id;
  const search = sp.toString() ? `?${sp.toString()}` : '';
  const moved = legacySetupTarget(null, sp, hash);
  if (moved) return <Navigate to={moved} replace />;
  if (list.isPending || me.isPending) return <ListSkeleton rows={2} />;
  if (list.error) return <ErrorBox error={list.error} onRetry={() => void list.refetch()} />;
  const all = list.data?.workstations ?? [];
  if (all.length === 0)
    return (
      <>
        <PageHeader title="Integrations" />
        <EmptyState
          title="No computer yet"
          description="Add a computer first; its issue trackers, MCP servers and delivery services are managed here."
        />
      </>
    );
  const last = readLastWorkstation(userId);
  const lastKnown = all.find((w) => w.id === last);
  const only = all.length === 1 ? all[0] : null;
  // A deep link (?focus=) with several workstations goes to the last one used when there is one.
  const target = only ?? (sp.get('focus') ? lastKnown : undefined);
  if (target) return <Navigate to={`/settings/computers/${target.id}/integrations${search}`} replace />;
  return (
    <>
      <PageHeader
        title="Integrations"
        sub="Choose the computer whose issue trackers, MCP servers and delivery services you want to manage."
      />
      <WorkstationChooser
        workstations={all}
        lastId={lastKnown?.id ?? null}
        search={search}
        onChoose={(id) => writeLastWorkstation(userId, id)}
      />
    </>
  );
}

function KeyLine({ keyId, name, w }: { keyId: string | null; name: string; w: RunnerCliSource }) {
  if (!keyId)
    return (
      <p className="text-sm text-muted" data-testid="key-line">
        {name} has not announced its encryption key yet, so secrets cannot be sent from here.
      </p>
    );
  return (
    <p className="text-sm text-muted" data-testid="key-line">
      Secrets are encrypted in this browser for this computer, key{' '}
      <code className="font-mono text-xs">{keyId}</code>.
      {/* only the real command of that computer, never the placeholder */}
      {runnerCliPrefix(w?.localAuthority) && (
        <>
          {' '}
          <RunnerCommand w={w} sub="doctor" /> shows the same id.
        </>
      )}
    </p>
  );
}

/**
 * `/settings/computers/:id/integrations`: the issue trackers, MCP servers and delivery services of one computer, with a
 * status of its code hosts and AI accounts that links to Settings. An old address for one of those goes there.
 */
export function Integrations() {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const { hash } = useLocation();
  const moved = legacySetupTarget(id ?? null, sp, hash);
  // Every hook runs on every render; a redirect passes no id, so no request goes out before it.
  const q = useWorkstationIntegrations(moved ? undefined : id);
  const ai = useAiRuntimes(moved ? undefined : id);
  const me = useMe();
  const focus = parseFocus(sp.get('focus'));
  const connectLink = sp.get('connect') === '1';
  const userId = me.data?.user.id;
  const cliW = useWorkstationCli(id);

  useEffect(() => {
    if (id && q.data) writeLastWorkstation(userId, id);
  }, [id, userId, q.data]);
  useEffect(() => {
    if (focus?.kind === 'mcp' && !focus.instance && q.data)
      document.getElementById('group-mcp')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [focus?.kind, focus?.instance, q.data]);

  if (moved) return <Navigate to={moved} replace />;
  if (q.isPending) return <ListSkeleton rows={4} />;
  if (q.error)
    return (
      <>
        <PageHeader title="Integrations" back={{ to: '/settings/computers', label: 'Computers' }} />
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      </>
    );
  const page = q.data;
  const ctx: PageCtx = {
    workstationId: page.workstation.id,
    workstationName: page.workstation.name,
    page,
    runner: cliW?.localAuthority ?? null,
  };
  const old = page.legacy || page.runner.integrationsVersion === null;
  const minRunner = INTEGRATION_KINDS[0]?.minRunner ?? '';
  const offline = !page.runner.connected;

  return (
    <>
      <PageHeader
        title={`Integrations on ${page.workstation.name}`}
        back={{ to: '/settings/computers', label: 'Computers' }}
        sub={
          <span className="flex flex-wrap items-center gap-3">
            <ConnectionDot
              connected={page.runner.connected}
              label={page.runner.connected ? 'Online' : 'Offline'}
            />
            <span data-testid="runner-version">
              {page.runner.version ? `Guildwise app ${page.runner.version}` : 'Guildwise app version unknown'}
            </span>
          </span>
        }
      />
      <div className="mb-4 flex flex-col gap-3">
        <KeyLine keyId={page.key?.keyId ?? null} name={page.workstation.name} w={cliW} />
        {old && (
          <Callout tone="warning" data-testid="old-runner-banner">
            Update the Guildwise app to {minRunner} or newer to connect from here; until then run the command
            shown under &ldquo;From a terminal&rdquo; on each tile. The states below are read-only.
          </Callout>
        )}
        {!old && page.runner.policy && !page.runner.policy.allowWeb && (
          <Callout tone="info" data-testid="web-off-banner">
            {runnerCliPrefix(cliW?.localAuthority) ? (
              <>
                Turned off on this computer (<RunnerCommand w={cliW} sub="integrations allow-web on" />)
              </>
            ) : (
              'Turned off on this computer.'
            )}
          </Callout>
        )}
        {offline && !old && (
          <Callout tone="info">
            {page.workstation.name} is offline. You can read the last known state only.
          </Callout>
        )}
        <div className="grid gap-3 md:grid-cols-2">
          <SetupLivesIn
            home="code"
            workstationId={page.workstation.id}
            facts={codeSetupFacts(page.integrations, undefined)}
          />
          <SetupLivesIn
            home="ai"
            workstationId={page.workstation.id}
            facts={ai.data ? aiSetupFacts(page.integrations, ai.data.tiles) : undefined}
          />
        </div>
      </div>

      <div className="flex flex-col gap-8">
        {GROUPS.map((g) => (
          <section
            key={g.id}
            id={`group-${g.id}`}
            aria-labelledby={`h-${g.id}`}
            data-testid={`group-${g.id}`}
          >
            <h2 id={`h-${g.id}`} className="mb-3 text-lg font-semibold text-fg">
              {g.title}
            </h2>
            <div className="flex flex-col gap-3">
              {g.kinds.map((kid) => {
                const kind = integrationKind(kid);
                if (!kind) return null;
                if (kind.id === 'mcp')
                  return (
                    <McpSignInList
                      key={kid}
                      ctx={ctx}
                      kind={kind}
                      statuses={page.integrations.filter((s) => s.kind === 'mcp')}
                      focusInstance={focus?.kind === 'mcp' ? focus.instance || null : null}
                      openConnect={connectLink}
                    />
                  );
                const rows = instancesOf(kind, page.integrations);
                return (
                  <div key={kid} className="flex flex-col gap-2">
                    {rows.map((r) => {
                      const status = 'kind' in r ? r : undefined;
                      const isFocus =
                        focus?.kind === kid &&
                        (focus.instance === r.instance ||
                          (!focus.instance && rows.length >= 1 && r === rows[0]));
                      return (
                        <IntegrationTile
                          key={r.instance}
                          ctx={ctx}
                          kind={kind}
                          instance={r.instance}
                          status={status}
                          highlight={isFocus}
                          openConnect={isFocus && connectLink}
                        />
                      );
                    })}
                    {typeof kind.instances === 'object' && runnerCanWeb(page, kind) && (
                      <div>
                        <ConnectAnother ctx={ctx} kind={kind} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
