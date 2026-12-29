import {
  CONNECTABLE_FORGES,
  type ConnectableForge,
  checkIdOf,
  FORGE_LABELS,
  type HealthComputer,
  INTEGRATION_KINDS,
  type IntegrationKind,
  integrationKind,
  type WorkstationDto,
} from '@aom/shared';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useGitReportWait, useGitSsh } from '../../api/queries/forges.ts';
import { useOrgHealth } from '../../api/queries/health.ts';
import { useIntegrationWorkstations, useWorkstationIntegrations } from '../../api/queries/integrations.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import {
  CODE_HOSTS,
  type CodeHost,
  type CodeHostFact,
  codeHostFacts,
  sshHostsInUse,
} from '../../lib/code-hosting.ts';
import { instancesOf, type PageCtx, parseFocus, runnerCanWeb } from '../../lib/integrations.ts';
import { settingsTarget } from '../../lib/service-home.ts';
import { ageLabel, formatDateTime } from '../../lib/time.ts';
import { deepLinkMode, useDeepLinkOpen } from '../../lib/useDeepLinkOpen.ts';
import { connectionOf, SshPanel } from '../GitConnections.tsx';
import { GitHubConnect } from '../github/GitHubConnect.tsx';
import { isOffline } from '../health/lines.ts';
import { WAIT_WORDS } from '../health/words.ts';
import { ConnectAnother } from '../integrations/ConnectAnother.tsx';
import { IntegrationTile } from '../integrations/IntegrationTile.tsx';
import { WaitStatus } from '../ui/WaitStatus.tsx';
import {
  Badge,
  Button,
  ButtonLink,
  Callout,
  ConfirmDialog,
  ConnectionDot,
  EmptyState,
  ErrorBox,
  ListSkeleton,
} from '../ui.tsx';
import { RunnerCommand } from '../workstations/RunnerCommand.tsx';
import {
  offlineNote,
  oldRunnerNote,
  otherComputerLine,
  setUpBy,
  sshTerminalSub,
  stopSshBody,
  stopSshTitle,
  CODE_WORDS as W,
  webOffNote,
} from './code-hosting-words.ts';

const STATE_TONE = {
  connected: 'green',
  not_connected: 'neutral',
  attention: 'amber',
  unknown: 'neutral',
} as const;

function SshBody({ ctx, w }: { ctx: PageCtx; w: WorkstationDto | undefined }) {
  const run = useGitSsh();
  // the answer is the computer's next git report (it sends one after every SSH change)
  const wait = useGitReportWait(w?.git?.checkedAt);
  const using = sshHostsInUse(w?.git?.connections);
  const [provider, setProvider] = useState<ConnectableForge>(using[0]?.provider ?? 'github');
  const [stopping, setStopping] = useState<{ provider: ConnectableForge; host: string } | null>(null);
  const [lastStop, setLastStop] = useState<{ provider: ConnectableForge; host: string } | null>(null);
  const stop = (s: { provider: ConnectableForge; host: string }) => {
    if (!w) return;
    setStopping(null);
    wait.start();
    run.mutate(
      {
        workstationId: w.id,
        provider: s.provider,
        ...(s.host ? { host: s.host } : {}),
        action: 'save',
        defaultMethod: 'https',
      },
      { onError: wait.cancel },
    );
  };
  if (!w)
    return (
      <p className="mt-2 text-sm text-muted" data-testid="ssh-terminal-hint">
        Run{' '}
        <RunnerCommand
          w={ctx.runner ? { localAuthority: ctx.runner } : null}
          sub={sshTerminalSub(provider)}
        />{' '}
        on {ctx.workstationName}.
      </p>
    );
  return (
    <div className="mt-2 flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-xs text-subtle">
        {W.sshProvider}
        <select
          aria-label="Code host for SSH"
          className="h-9 w-56 rounded-control border border-control bg-surface px-2 text-sm text-fg [@media(pointer:coarse)]:h-11"
          value={provider}
          onChange={(e) => setProvider(e.target.value as ConnectableForge)}
        >
          {CONNECTABLE_FORGES.map((f) => (
            <option key={f} value={f}>
              {FORGE_LABELS[f]}
            </option>
          ))}
        </select>
      </label>
      <SshPanel key={provider} w={w} provider={provider} c={connectionOf(w, provider)} />
      {using.map((c) => (
        <div key={`${c.provider}:${c.host}`}>
          <Button
            size="sm"
            variant="secondary"
            disabled={!ctx.page.runner.connected || wait.phase === 'waiting'}
            data-testid={`ssh-stop-${c.provider}`}
            onClick={() => setStopping({ provider: c.provider, host: c.host })}
          >
            {W.stopSsh}
            {c.host ? ` (${c.host})` : ''}
          </Button>
        </div>
      ))}
      <ErrorBox error={run.error} />
      {stopping && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setStopping(null)}
          title={stopSshTitle(stopping.host || FORGE_LABELS[stopping.provider])}
          description={stopSshBody(ctx.workstationName, stopping.host || FORGE_LABELS[stopping.provider])}
          confirmLabel={W.stopSsh}
          onConfirm={() => {
            setLastStop(stopping);
            stop(stopping);
          }}
        />
      )}
      <WaitStatus
        phase={wait.phase}
        label={WAIT_WORDS.saving}
        computer={w.name}
        answered={WAIT_WORDS.savedOn(w.name)}
        {...(lastStop ? { onTryAgain: () => stop(lastStop) } : {})}
        data-testid="ssh-stop-status"
      />
    </div>
  );
}

function ForgeTiles({
  ctx,
  kind,
  openConnect,
  focusInstance = '',
}: {
  ctx: PageCtx;
  kind: IntegrationKind;
  openConnect: boolean;
  /** The host a deep link named; '' is the first tile. */
  focusInstance?: string;
}) {
  const rows = instancesOf(kind, ctx.page.integrations);
  const at = Math.max(
    0,
    rows.findIndex((r) => r.instance === focusInstance),
  );
  return (
    <div className="mt-2 flex flex-col gap-2">
      {rows.map((r, i) => (
        <IntegrationTile
          key={r.instance}
          ctx={ctx}
          kind={kind}
          instance={r.instance}
          status={'kind' in r ? r : undefined}
          highlight={!!focusInstance && i === at}
          openConnect={openConnect && i === at}
        />
      ))}
      {typeof kind.instances === 'object' && runnerCanWeb(ctx.page, kind) && (
        <div>
          <ConnectAnother ctx={ctx} kind={kind} />
        </div>
      )}
    </div>
  );
}

function RowBody({
  host,
  ctx,
  w,
  fromConnect,
  focusInstance,
  focusAccess,
}: {
  host: CodeHost;
  ctx: PageCtx;
  w: WorkstationDto | undefined;
  fromConnect: boolean;
  focusInstance: string;
  focusAccess: boolean;
}) {
  if (host === 'ssh') return <SshBody ctx={ctx} w={w} />;
  const kind = integrationKind(host);
  if (host === 'github')
    return (
      <>
        <GitHubConnect
          w={{ id: ctx.workstationId, name: ctx.workstationName, connected: ctx.page.runner.connected }}
          c={connectionOf(w, 'github')}
          focusAccess={focusAccess}
        />
        {kind && (
          <details className="mt-2" data-testid="github-other-ways">
            <summary className="cursor-pointer text-sm font-medium text-muted hover:text-fg">
              {W.otherWays}
            </summary>
            <ForgeTiles ctx={ctx} kind={kind} openConnect={false} />
          </details>
        )}
      </>
    );
  return kind ? (
    <ForgeTiles ctx={ctx} kind={kind} openConnect={fromConnect} focusInstance={focusInstance} />
  ) : null;
}

/** What a deep link asks of one own computer. */
interface RowTarget {
  host: CodeHost | null;
  instance: string;
  connect: boolean;
  access: boolean;
}

function CodeHostRow({
  fact,
  ctx,
  w,
  target = null,
  ready = true,
  quiet = false,
}: {
  fact: CodeHostFact;
  ctx: PageCtx;
  w: WorkstationDto | undefined;
  /** Set when a deep link names this row. */
  target?: RowTarget | null;
  /** The row's state is loaded (until then a deep link waits before choosing Connect or Manage). */
  ready?: boolean;
  /** A deep link targets another row or computer: do not open by itself. */
  quiet?: boolean;
}) {
  const idle = fact.state === 'not_connected' || fact.state === 'unknown';
  // GitHub opens by itself when connected: the account, the access card and Disconnect are the drawn content
  const [open, setOpen] = useDeepLinkOpen(!!target, deepLinkMode(!!target?.connect, idle, ready), () =>
    !quiet && fact.host === 'github' && fact.state === 'connected' ? 'manage' : null,
  );
  return (
    <li
      className="rounded-card border border-line bg-surface p-3"
      data-testid={`code-${ctx.workstationId}-${fact.host}`}
      data-state={fact.state}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg">{W.hostLabel[fact.host]}</span>
        <Badge tone={STATE_TONE[fact.state]}>{W.stateLabel[fact.state]}</Badge>
        {fact.account && <span className="text-sm text-fg">{fact.account}</span>}
        {fact.where?.map((h) => (
          <code key={h} className="font-mono text-xs text-muted">
            {h}
          </code>
        ))}
        {fact.checkedAt && (
          <span className="text-xs text-subtle" title={formatDateTime(fact.checkedAt)}>
            Checked {ageLabel(fact.checkedAt)} ago
          </span>
        )}
        <Button
          size="sm"
          variant={idle ? 'primary' : 'secondary'}
          className="ml-auto"
          data-testid={`code-${ctx.workstationId}-${fact.host}-toggle`}
          onClick={() => setOpen(open ? null : idle ? 'connect' : 'manage')}
        >
          {open ? W.hide : idle ? W.connect : W.manage}
        </Button>
      </div>
      {fact.host !== 'ssh' && fact.state === 'not_connected' ? (
        <p className="mt-1 text-xs text-subtle" data-testid={`code-${ctx.workstationId}-${fact.host}-detail`}>
          {W.notSignedIn}
        </p>
      ) : fact.host !== 'ssh' && fact.state === 'attention' && fact.refused ? (
        <p className="mt-1 text-xs text-subtle" data-testid={`code-${ctx.workstationId}-${fact.host}-detail`}>
          {W.refused}
        </p>
      ) : (
        fact.detail && fact.state !== 'connected' && <p className="mt-1 text-xs text-subtle">{fact.detail}</p>
      )}
      {open && (
        <RowBody
          host={fact.host}
          ctx={ctx}
          w={w}
          fromConnect={open === 'connect'}
          focusInstance={target?.instance ?? ''}
          focusAccess={!!target?.access}
        />
      )}
    </li>
  );
}

function OwnComputer({
  summary,
  w,
  target = null,
  ready = true,
  quiet = false,
}: {
  summary: { id: string; name: string; connected: boolean; lastSeenAt: string | null };
  w: WorkstationDto | undefined;
  /** Set on the computer a deep link targets. */
  target?: RowTarget | null;
  /** The computer's git connections are loaded. */
  ready?: boolean;
  /** A deep link targets another computer. */
  quiet?: boolean;
}) {
  const q = useWorkstationIntegrations(summary.id);
  const page = q.data;
  const loaded = !!page;
  const isTarget = !!target;
  useEffect(() => {
    if (isTarget && loaded)
      document.getElementById(`code-computer-${summary.id}`)?.scrollIntoView?.({ block: 'start' });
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
  const facts = codeHostFacts(page?.integrations, w?.git?.connections);
  return (
    <section
      id={`code-computer-${summary.id}`}
      className="rounded-card border border-line p-4"
      data-testid={`code-computer-${summary.id}`}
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
              <Callout tone="info" data-testid="code-offline">
                {offlineNote(summary.name)}
              </Callout>
            )}
            {old && (
              <Callout tone="warning" data-testid="code-old-runner">
                {oldRunnerNote(INTEGRATION_KINDS[0]?.minRunner ?? '')}
              </Callout>
            )}
            {!old && page.runner.policy && !page.runner.policy.allowWeb && (
              <Callout tone="info" data-testid="code-web-off">
                {webOffNote} (<RunnerCommand w={w} sub="integrations allow-web on" />)
              </Callout>
            )}
          </div>
          <ul className="flex flex-col gap-2">
            {CODE_HOSTS.map((h) => (
              <CodeHostRow
                key={h}
                fact={facts[h]}
                ctx={ctx}
                w={w}
                target={target?.host === h ? target : null}
                ready={ready}
                quiet={quiet || (!!target?.host && target.host !== h)}
              />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function OtherComputer({ c }: { c: HealthComputer }) {
  const record = c.preflight?.checks.find((r) => checkIdOf(r.id) === 'git-host-sign-in');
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
      data-testid={`code-computer-${c.id}`}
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
        <div data-testid={`code-record-${c.id}`}>
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={tone}>{label}</Badge>
            <span className="text-sm text-fg">
              {record.state === 'ok' ? record.detail : otherComputerLine(record.state, c.ownerName)}
            </span>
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

/** Settings > Code hosting: the five code hosts of every computer, and the one place to connect, change and disconnect them. */
export function CodeHosting() {
  const own = useIntegrationWorkstations();
  const ws = useWorkstations();
  const health = useOrgHealth();
  const [sp] = useSearchParams();
  const asked = settingsTarget(sp);
  if (own.isPending && health.isPending) return <ListSkeleton rows={3} />;
  if (own.error && health.error)
    return (
      <div data-testid="code-error">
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
  const focus = parseFocus(asked.service);
  const host = (CODE_HOSTS as readonly string[]).includes(focus?.kind ?? '')
    ? (focus?.kind as CodeHost)
    : null;
  const target: RowTarget | null = targetId
    ? { host, instance: focus?.instance ?? '', connect: asked.connect, access: asked.access }
    : null;
  if (own.data && health.data && mine.length === 0 && others.length === 0)
    return (
      <EmptyState
        data-testid="code-empty"
        title={W.noComputerTitle}
        description={W.noComputerBody}
        action={<ButtonLink to="/settings/computers?add=1">{W.noComputerAction}</ButtonLink>}
      />
    );
  return (
    <div className="flex flex-col gap-6">
      <section data-testid="code-own" className="flex flex-col gap-3">
        {own.error ? (
          <ErrorBox error={own.error} onRetry={() => void own.refetch()} />
        ) : own.isPending ? (
          <ListSkeleton rows={2} />
        ) : (
          mine.map((m) => (
            <OwnComputer
              key={m.id}
              summary={m}
              w={ws.data?.find((x) => x.id === m.id)}
              target={m.id === targetId ? target : null}
              ready={!ws.isPending}
              quiet={!!targetId && m.id !== targetId}
            />
          ))
        )}
      </section>
      {(others.length > 0 || health.error) && (
        <section data-testid="code-others" className="flex flex-col gap-3">
          {others.length > 0 && <h2 className="text-sm font-medium text-subtle">{W.othersSection}</h2>}
          {health.error ? (
            <ErrorBox error={health.error} onRetry={() => void health.refetch()} />
          ) : (
            others.map((c) => <OtherComputer key={c.id} c={c} />)
          )}
        </section>
      )}
    </div>
  );
}
