import {
  type AiRuntimesResponse,
  checkIdOf,
  type HealthComputer,
  INTEGRATION_KINDS,
  integrationKind,
  type WorkstationDto,
} from '@aom/shared';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useAiRuntimes } from '../../api/queries/ai-runtimes.ts';
import { useOrgHealth } from '../../api/queries/health.ts';
import {
  isRequestTerminal,
  useInstallRuntime,
  useIntegrationRequest,
  useIntegrationWorkstations,
  useWorkstationIntegrations,
} from '../../api/queries/integrations.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import {
  AI_SERVICES,
  type AiLoginService,
  type AiService,
  type AiServiceFact,
  aiServiceFacts,
  LOGIN_KIND,
} from '../../lib/ai-accounts.ts';
import { instancesOf, type PageCtx, parseFocus, runnerCanWeb } from '../../lib/integrations.ts';
import { newId } from '../../lib/secure.ts';
import { homeOfKind, type SettingsTarget, settingsTarget } from '../../lib/service-home.ts';
import { ageLabel, formatDateTime } from '../../lib/time.ts';
import { deepLinkMode, useDeepLinkOpen } from '../../lib/useDeepLinkOpen.ts';
import { DRAWN, RUNTIME_NAMES, UNDRAWN } from '../../pages/ai-signin/words.ts';
import { ComputerPlans, RunOutCard } from '../ai-capacity/AccountCapacity.tsx';
import { isOffline } from '../health/lines.ts';
import { AccountSharing, AiTile, PromoteError } from '../integrations/AiRuntimeSection.tsx';
import { ConnectAnother } from '../integrations/ConnectAnother.tsx';
import { IntegrationTile } from '../integrations/IntegrationTile.tsx';
import {
  Badge,
  Button,
  ButtonLink,
  Callout,
  ConnectionDot,
  EmptyState,
  ErrorBox,
  ListSkeleton,
} from '../ui.tsx';
import { supportsBackends } from '../workstations/ModelProviders.tsx';
import { NoClaudeSetup } from '../workstations/NoClaudeSetup.tsx';
import { RunnerCommand } from '../workstations/RunnerCommand.tsx';
import {
  install,
  lastKnown,
  namedLine,
  offlineNote,
  oldRunnerNote,
  setUpBy,
  terminalSignOut,
  AI_WORDS as W,
  webOffNote,
} from './ai-accounts-words.ts';

const STATE_TONE = {
  connected: 'green',
  not_connected: 'neutral',
  attention: 'amber',
  unknown: 'neutral',
} as const;

type Runtimes = ReturnType<typeof useAiRuntimes>;

/** Installs Claude Code or Codex on the computer (the runner's existing install request). */
function InstallRuntime({ ctx, kind }: { ctx: PageCtx; kind: 'claude-code' | 'codex' }) {
  const run = useInstallRuntime(ctx.workstationId);
  const [requestId, setRequestId] = useState<string | null>(null);
  const req = useIntegrationRequest(ctx.workstationId, requestId);
  const runtime = RUNTIME_NAMES[kind === 'claude-code' ? 'claude' : 'chatgpt'];
  const online = ctx.page.runner.connected;
  const state = req.data?.state;
  const busy = run.isPending || (!!requestId && !run.error && !isRequestTerminal(state));
  const failed = state === 'failed' || state === 'expired' || !!run.error;
  return (
    <div className="mt-2 flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="primary"
          disabled={!online || busy}
          title={online ? undefined : `${ctx.workstationName} is offline.`}
          loading={busy}
          data-testid={`ai-install-${ctx.workstationId}-${kind}`}
          onClick={() => {
            const id = newId();
            setRequestId(id);
            run.mutate({ requestId: id, kind });
          }}
        >
          {install(runtime)}
        </Button>
        {busy && (
          <span className="text-xs text-muted">{UNDRAWN.installing(runtime, ctx.workstationName)}</span>
        )}
      </div>
      {failed && (
        <p className="text-xs text-danger-soft-fg" role="alert">
          {UNDRAWN.installFailed(runtime, ctx.workstationName)}
          {req.data?.error ? ` ${req.data.error}` : ''}
        </p>
      )}
      <ErrorBox error={run.error} />
    </div>
  );
}

function RuntimesBody({
  d,
  children,
}: {
  d: Runtimes;
  children: (data: AiRuntimesResponse) => React.ReactNode;
}) {
  if (d.isPending) return <ListSkeleton rows={1} />;
  if (d.error || !d.data)
    return (
      <div className="mt-2" data-testid="ai-runtimes-error">
        <p className="mb-1 text-sm text-muted">{W.runtimesFailed}</p>
        <ErrorBox error={d.error ?? new Error(W.runtimesFailed)} onRetry={() => void d.refetch()} />
      </div>
    );
  return <>{children(d.data)}</>;
}

function ClaudeBody({
  ctx,
  openConnect,
  focusInstance,
}: {
  ctx: PageCtx;
  openConnect: boolean;
  /** The account a deep link named; '' is the main one. */
  focusInstance: string;
}) {
  const kind = integrationKind('claude-code');
  if (!kind) return null;
  const rows = instancesOf(kind, ctx.page.integrations);
  const at = Math.max(
    0,
    rows.findIndex((r) => r.instance === focusInstance),
  );
  const main = ctx.page.integrations.find((s) => s.kind === 'claude-code' && s.instance === '');
  const needsInstall = !!main?.installable && main.state !== 'connected';
  return (
    <div className="mt-2 flex flex-col gap-2">
      <ComputerPlans workstationId={ctx.workstationId} scope="claude-code" />
      {needsInstall && <InstallRuntime ctx={ctx} kind="claude-code" />}
      {rows.map((r, i) => (
        <IntegrationTile
          key={r.instance}
          ctx={ctx}
          kind={kind}
          instance={r.instance}
          status={'kind' in r ? r : undefined}
          highlight={!!focusInstance && i === at}
          openConnect={openConnect && !needsInstall && i === at}
        />
      ))}
      {runnerCanWeb(ctx.page, kind) && (
        <div>
          <ConnectAnother ctx={ctx} kind={kind} />
        </div>
      )}
    </div>
  );
}

function LoginRuntimeBody({
  service,
  fact,
  ctx,
  d,
  openConnect,
  focus,
}: {
  service: Exclude<AiLoginService, 'claude'>;
  fact: AiServiceFact;
  ctx: PageCtx;
  d: Runtimes;
  openConnect: boolean;
  focus: { kind: string; instance: string } | null;
}) {
  const scope = LOGIN_KIND[service];
  const main = ctx.page.integrations.find((s) => s.kind === scope && s.instance === '');
  return (
    <div className="mt-2 flex flex-col gap-2">
      <ComputerPlans workstationId={ctx.workstationId} scope={scope} />
      {scope === 'codex' && main?.installable && main.state !== 'connected' && (
        <InstallRuntime ctx={ctx} kind="codex" />
      )}
      <RuntimesBody d={d}>
        {(data) => {
          const tile = (data.tiles ?? []).find((t) => t.id === scope);
          return tile ? (
            <AiTile
              tile={tile}
              ctx={ctx}
              online={data.online}
              pinned={data.pinnedProjects ?? []}
              agents={data.mainAccountAgents ?? []}
              focus={focus?.kind === scope ? focus : openConnect ? { kind: scope, instance: '' } : null}
              openConnect={openConnect}
            />
          ) : (
            <p className="text-sm text-muted">{W.notReported}</p>
          );
        }}
      </RuntimesBody>
      {/* an older runner gives no sign-out answer: the main sign-out stays a terminal step */}
      {fact.state === 'connected' && !main?.signOut && (
        <p className="text-xs text-subtle" data-testid={`ai-${ctx.workstationId}-${service}-terminal`}>
          {terminalSignOut(service, ctx.workstationName)}
        </p>
      )}
    </div>
  );
}

function KeysBody({
  ctx,
  d,
  w,
  openConnect,
  focus,
}: {
  ctx: PageCtx;
  d: Runtimes;
  w: WorkstationDto | undefined;
  openConnect: boolean;
  focus: { kind: string; instance: string } | null;
}) {
  return (
    <div className="mt-2 flex flex-col gap-2">
      {w && supportsBackends(w.runtimes) && <NoClaudeSetup w={w} canEdit />}
      <ComputerPlans workstationId={ctx.workstationId} scope="direct" />
      <RuntimesBody d={d}>
        {(data) => {
          const tiles = data.tiles ?? [];
          const keys = tiles.filter((t) => t.kind === 'key');
          const opencode = tiles.find((t) => t.id === 'opencode');
          // a deep link names its key scope; a bare Connect opens the first key
          const target = keys.find((t) => t.id === focus?.kind)?.id ?? keys[0]?.id;
          return (
            <>
              {keys.map((t) => (
                <AiTile
                  key={t.id}
                  tile={t}
                  ctx={ctx}
                  online={data.online}
                  pinned={data.pinnedProjects ?? []}
                  focus={
                    (openConnect || focus) && target
                      ? { kind: target, instance: focus?.kind === target ? focus.instance : '' }
                      : null
                  }
                  openConnect={openConnect && t.id === target}
                />
              ))}
              {opencode && (
                <AiTile
                  tile={opencode}
                  ctx={ctx}
                  online={data.online}
                  pinned={data.pinnedProjects ?? []}
                  focus={null}
                  openConnect={false}
                />
              )}
            </>
          );
        }}
      </RuntimesBody>
      <p className="text-sm">
        <Link to="/settings/providers" className="text-brand-text underline">
          {W.modelProviders}
        </Link>
      </p>
    </div>
  );
}

function AiServiceRow({
  fact,
  ctx,
  d,
  online,
  lastSeenAt,
  w,
  target = null,
  ready = true,
  focus = null,
  quiet = false,
}: {
  fact: AiServiceFact;
  ctx: PageCtx;
  d: Runtimes;
  online: boolean;
  lastSeenAt: string | null;
  w: WorkstationDto | undefined;
  /** Set when a deep link names this row: opens it once, `connect` asks for the connect flow. */
  target?: { connect: boolean } | null;
  /** The row's state is loaded (until then a deep link waits before choosing Connect or Manage). */
  ready?: boolean;
  /** The account a deep link named. */
  focus?: { kind: string; instance: string } | null;
  /** A deep link targets another row or computer: do not open by itself. */
  quiet?: boolean;
}) {
  const idle = fact.state === 'not_connected' || fact.state === 'unknown';
  // Claude opens by itself when connected: the drawn s-05 shows its account without a click
  const [open, setOpen] = useDeepLinkOpen(!!target, deepLinkMode(!!target?.connect, idle, ready), () =>
    !quiet && fact.service === 'claude' && fact.state === 'connected' ? 'manage' : null,
  );
  const id = `ai-${ctx.workstationId}-${fact.service}`;
  const named = fact.named.map((n) => n.key);
  return (
    <li className="rounded-card border border-line bg-surface p-3" data-testid={id} data-state={fact.state}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex flex-col">
          <span className="font-medium text-fg">{W.serviceLabel[fact.service]}</span>
          <span className="text-xs text-subtle">{W.runtimeLabel[fact.service]}</span>
        </span>
        <Badge tone={STATE_TONE[fact.state]}>{W.stateLabel[fact.state]}</Badge>
        {fact.service !== 'keys' && fact.account && <span className="text-sm text-fg">{fact.account}</span>}
        {fact.keyEnding && <span className="text-sm text-fg">{DRAWN.keyEnding(fact.keyEnding)}</span>}
        {fact.service === 'keys' &&
          fact.keys?.map((k) => (
            <span key={k.scope} className="text-sm text-fg">
              {k.label}
              {k.source === 'org' ? ` ${W.orgKey}` : ''}
            </span>
          ))}
        {named.length > 0 && <span className="text-xs text-muted">{namedLine(named)}</span>}
        {fact.service !== 'keys' && fact.checkedAt && (
          <span className="text-xs text-subtle" title={formatDateTime(fact.checkedAt)}>
            Checked {ageLabel(fact.checkedAt)} ago
          </span>
        )}
        {fact.service === 'keys' && fact.state !== 'unknown' && (
          <span className="text-xs text-subtle">
            {online ? W.live : lastSeenAt ? lastKnown(formatDateTime(lastSeenAt)) : W.offline}
          </span>
        )}
        <Button
          size="sm"
          variant={idle ? 'primary' : 'secondary'}
          className="ml-auto"
          data-testid={`${id}-toggle`}
          onClick={() => setOpen(open ? null : idle ? 'connect' : 'manage')}
        >
          {open ? W.hide : idle ? W.connect : W.manage}
        </Button>
      </div>
      {fact.detail && <p className="mt-1 text-xs text-subtle">{fact.detail}</p>}
      {open && (
        <RowBody
          service={fact.service}
          fact={fact}
          ctx={ctx}
          d={d}
          w={w}
          openConnect={open === 'connect'}
          focus={focus}
        />
      )}
    </li>
  );
}

function RowBody({
  service,
  fact,
  ctx,
  d,
  w,
  openConnect,
  focus,
}: {
  service: AiService;
  fact: AiServiceFact;
  ctx: PageCtx;
  d: Runtimes;
  w: WorkstationDto | undefined;
  openConnect: boolean;
  focus: { kind: string; instance: string } | null;
}) {
  if (service === 'claude')
    return <ClaudeBody ctx={ctx} openConnect={openConnect} focusInstance={focus?.instance ?? ''} />;
  if (service === 'keys') return <KeysBody ctx={ctx} d={d} w={w} openConnect={openConnect} focus={focus} />;
  return (
    <LoginRuntimeBody service={service} fact={fact} ctx={ctx} d={d} openConnect={openConnect} focus={focus} />
  );
}

const ROW_OF_KIND: Record<string, AiService> = {
  'claude-code': 'claude',
  codex: 'chatgpt',
  gemini: 'gemini',
};

/** The row and account a deep link's `service` names: a row id, a login kind, or a key scope / opencode (Model keys). */
function rowTarget(t: SettingsTarget): RowTarget {
  const f = parseFocus(t.service);
  if (!f) return { service: null, connect: t.connect, focus: null };
  if ((AI_SERVICES as readonly string[]).includes(f.kind))
    return { service: f.kind as AiService, connect: t.connect, focus: null };
  const row = ROW_OF_KIND[f.kind] ?? (homeOfKind(f.kind) === 'ai' ? 'keys' : null);
  return { service: row, connect: t.connect, focus: row ? f : null };
}

/** What a deep link asks of one own computer. */
interface RowTarget {
  service: AiService | null;
  connect: boolean;
  focus: { kind: string; instance: string } | null;
}

function OwnComputerAi({
  summary,
  w,
  target,
  quiet,
}: {
  summary: { id: string; name: string; connected: boolean; lastSeenAt: string | null };
  w: WorkstationDto | undefined;
  /** Set on the computer a deep link targets. */
  target: RowTarget | null;
  /** A deep link targets another computer. */
  quiet: boolean;
}) {
  const q = useWorkstationIntegrations(summary.id);
  const d = useAiRuntimes(summary.id);
  const page = q.data;
  const loaded = !!page;
  const isTarget = !!target;
  useEffect(() => {
    if (isTarget && loaded)
      document.getElementById(`ai-computer-${summary.id}`)?.scrollIntoView?.({ block: 'start' });
  }, [isTarget, loaded, summary.id]);
  const online = page ? page.runner.connected : summary.connected;
  const old = !!page && (page.legacy || page.runner.integrationsVersion === null);
  const ctx: PageCtx | null = page
    ? {
        workstationId: summary.id,
        workstationName: page.workstation.name,
        page,
        runner: w?.localAuthority ?? null,
      }
    : null;
  const facts = aiServiceFacts(page?.integrations, d.data?.tiles);
  return (
    <section
      id={`ai-computer-${summary.id}`}
      className="rounded-card border border-line p-4"
      data-testid={`ai-computer-${summary.id}`}
      data-mine="true"
    >
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold text-fg">{summary.name}</h2>
        <ConnectionDot connected={online} label={online ? W.online : W.offline} />
        {!online && summary.lastSeenAt && (
          <span className="text-sm text-muted">Last seen {formatDateTime(summary.lastSeenAt)}</span>
        )}
        {page?.runner.version && (
          <span className="text-xs text-subtle">Guildwise app {page.runner.version}</span>
        )}
      </div>
      {q.isPending && <ListSkeleton rows={2} />}
      {q.error && <ErrorBox error={q.error} onRetry={() => void q.refetch()} />}
      {page && ctx && (
        <>
          <div className="mb-3 flex flex-col gap-2">
            {!online && !old && (
              <Callout tone="info" data-testid="ai-offline">
                {offlineNote(summary.name)}
              </Callout>
            )}
            {old && (
              <Callout tone="warning" data-testid="ai-old-runner">
                {oldRunnerNote(INTEGRATION_KINDS[0]?.minRunner ?? '')}
              </Callout>
            )}
            {!old && page.runner.policy && !page.runner.policy.allowWeb && (
              <Callout tone="info" data-testid="ai-web-off">
                {webOffNote} (<RunnerCommand w={w ?? null} sub="integrations allow-web on" />)
              </Callout>
            )}
            <PromoteError lastPromote={d.data?.lastPromote ?? null} />
          </div>
          <ul className="flex flex-col gap-2">
            {AI_SERVICES.map((s) => {
              const hit = target?.service === s;
              return (
                <AiServiceRow
                  key={s}
                  fact={facts[s]}
                  ctx={ctx}
                  d={d}
                  w={w}
                  online={online}
                  lastSeenAt={summary.lastSeenAt}
                  target={hit ? target : null}
                  ready={!d.isPending}
                  focus={hit ? target.focus : null}
                  quiet={quiet || (!!target?.service && !hit)}
                />
              );
            })}
          </ul>
          {d.data && (
            <div className="mt-3">
              <AccountSharing workstationId={summary.id} shareAccounts={d.data.shareAccounts ?? false} />
            </div>
          )}
        </>
      )}
    </section>
  );
}

function OtherComputerAi({ c }: { c: HealthComputer }) {
  const record = c.preflight?.checks.find((r) => checkIdOf(r.id) === 'ai-runtime-sign-in');
  const offline = isOffline(c, Date.now());
  const label = !record
    ? null
    : record.state === 'ok'
      ? W.stateLabel.connected
      : record.state === 'failed' || record.state === 'needs_you'
        ? W.needsAttention
        : W.checking;
  const tone = !record
    ? 'neutral'
    : record.state === 'ok'
      ? 'green'
      : record.state === 'waiting'
        ? 'neutral'
        : 'amber';
  return (
    <section
      className="rounded-card border border-line p-4"
      data-testid={`ai-computer-${c.id}`}
      data-mine="false"
    >
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold text-fg">{c.name}</h2>
        <span className="text-sm text-muted">{c.ownerName}’s computer</span>
        <ConnectionDot connected={c.connected} label={c.connected ? W.online : W.offline} />
        {(offline || !c.connected) && c.lastSeenAt && (
          <span className="text-sm text-muted">Last seen {formatDateTime(c.lastSeenAt)}</span>
        )}
      </div>
      {record && label ? (
        <div data-testid={`ai-record-${c.id}`}>
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={tone}>{label}</Badge>
            <span className="text-sm text-fg">{record.detail}</span>
            {c.preflight && (
              <span className="text-xs text-subtle" title={formatDateTime(c.preflight.checkedAt)}>
                Checked {ageLabel(c.preflight.checkedAt)} ago
              </span>
            )}
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted">{W.notReported}</p>
      )}
      <p className="mt-2 text-xs text-subtle">{setUpBy(c.ownerName)}</p>
    </section>
  );
}

/** Settings > AI accounts: Claude, ChatGPT, Gemini and the model keys of every computer, and the one place to manage them. */
export function AiAccounts() {
  const own = useIntegrationWorkstations();
  const ws = useWorkstations();
  const health = useOrgHealth();
  const [sp] = useSearchParams();
  const asked = settingsTarget(sp);
  if (own.isPending && health.isPending) return <ListSkeleton rows={3} />;
  if (own.error && health.error)
    return (
      <div data-testid="ai-error">
        <ErrorBox
          error={own.error}
          onRetry={() => {
            void own.refetch();
            void health.refetch();
          }}
        />
      </div>
    );
  const mine = own.data?.workstations ?? [];
  const mineIds = new Set(mine.map((m) => m.id));
  const others = (health.data?.computers ?? []).filter((c) => !c.mine && !mineIds.has(c.id));
  // A deep link opens one own computer's row; an id that is not an own computer opens nothing
  const targetId =
    asked.computer && mineIds.has(asked.computer)
      ? asked.computer
      : !asked.computer && (asked.service || asked.connect) && mine.length === 1
        ? (mine[0]?.id ?? null)
        : null;
  const target: RowTarget | null = targetId ? rowTarget(asked) : null;
  if (own.data && health.data && mine.length === 0 && others.length === 0)
    return (
      <EmptyState
        data-testid="ai-empty"
        title={W.noComputerTitle}
        description={W.noComputerBody}
        action={<ButtonLink to="/settings/computers?add=1">{W.noComputerAction}</ButtonLink>}
      />
    );
  return (
    <div className="flex flex-col gap-6">
      {mine.length > 0 && <RunOutCard />}
      <section data-testid="ai-own" className="flex flex-col gap-3">
        {own.error ? (
          <ErrorBox error={own.error} onRetry={() => void own.refetch()} />
        ) : own.isPending ? (
          <ListSkeleton rows={2} />
        ) : (
          mine.map((m) => (
            <OwnComputerAi
              key={m.id}
              summary={m}
              w={ws.data?.find((x) => x.id === m.id)}
              target={m.id === targetId ? target : null}
              quiet={!!targetId && m.id !== targetId}
            />
          ))
        )}
      </section>
      {(others.length > 0 || health.error) && (
        <section data-testid="ai-others" className="flex flex-col gap-3">
          {others.length > 0 && <h2 className="text-sm font-medium text-subtle">{W.othersSection}</h2>}
          {health.error ? (
            <ErrorBox error={health.error} onRetry={() => void health.refetch()} />
          ) : (
            others.map((c) => <OtherComputerAi key={c.id} c={c} />)
          )}
        </section>
      )}
    </div>
  );
}
