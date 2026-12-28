import type { HealthComputer } from '@aom/shared';
import { checkIdOf, SAFETY_CHOICE_WORDS, SAFETY_STATE_WORDS, safetySettingsValue } from '@aom/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { useBulkMoveTargets } from '../../api/queries/agent-move.ts';
import { useOrgHealth } from '../../api/queries/health.ts';
import { useWorkstationSafety } from '../../api/queries/safety.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import { MoveAllAgentsDialog } from '../../components/agents/MoveAllAgentsDialog.tsx';
import { isOffline } from '../../components/health/lines.ts';
import { HEALTH_WORDS as W } from '../../components/health/words.ts';
import {
  Badge,
  Button,
  ButtonLink,
  ErrorBox,
  PageHeader,
  PageSkeleton,
  useToast,
} from '../../components/ui.tsx';
import { SafetyChoice } from '../../components/workstations/SafetyChoice.tsx';
import { UninstallPanel } from '../../components/workstations/UninstallPanel.tsx';

const OS: Record<string, string> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };
const osOf = (p: string | null) => (p ? (OS[p] ?? p) : 'Computer');
/** How long "Try to reconnect" watches for the computer to come back. */
export const RECONNECT_WATCH_MS = 2 * 60_000;

/** The old-way step that starts Guildwise again on a computer (docs/RUNNER.md). */
export function reconnectStep(c: Pick<HealthComputer, 'platform' | 'cloudKind'>): string {
  if (c.cloudKind === 'codespaces') return 'Start it again from Computers > Cloud computers.';
  if (c.platform === 'darwin')
    return 'On the Mac, run: launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner';
  if (c.platform === 'win32') return 'Sign in to the PC; Guildwise starts with it.';
  return 'On the computer, run: systemctl --user restart aom-runner';
}

function dayOf(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

/** Settings > Computers (boards s-03, s-04): one card per computer of the organization. */
export function SettingsComputers() {
  const health = useOrgHealth();
  // the runner's own command prefix of the caller's online computers: it names the system, instance and runner user
  const ws = useWorkstations({ refetchInterval: false });
  const cliOf = new Map((ws.data ?? []).map((w) => [w.id, w.localAuthority?.cli ?? null]));
  const { hash } = useLocation();
  useEffect(() => {
    if (!hash || !health.data) return;
    document.getElementById(hash.slice(1))?.scrollIntoView?.({ block: 'start' });
  }, [hash, health.data]);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={W.computersTitle}
        sub={W.computersSub}
        actions={
          <ButtonLink to="/workstations?add=1" variant="primary">
            {W.addComputer}
          </ButtonLink>
        }
      />
      {health.isPending ? (
        <PageSkeleton label={W.checking} panels={1} />
      ) : health.isError ? (
        <ErrorBox error={health.error} onRetry={() => void health.refetch()} />
      ) : health.data.computers.length === 0 ? (
        <div className="rounded-[10px] border border-line p-4" data-testid="computers-empty">
          <p className="font-medium">{W.noComputer}</p>
          <p className="text-sm text-subtle">{W.noComputerSub}</p>
          <ButtonLink to="/workstations?add=1" variant="primary" className="mt-3">
            {W.connectThis}
          </ButtonLink>
        </div>
      ) : (
        health.data.computers.map((c) => <ComputerCard key={c.id} c={c} cli={cliOf.get(c.id) ?? null} />)
      )}
    </div>
  );
}

function ComputerCard({ c, cli }: { c: HealthComputer; cli: string | null }) {
  const offline = isOffline(c, Date.now());
  const record = (id: string) => c.preflight?.checks.find((r) => checkIdOf(r.id) === id);
  const sandbox = record('sandbox');
  const disk = record('free-disk');
  return (
    <section
      id={`computer-${c.id}`}
      className="rounded-[10px] border border-line p-4"
      data-testid={`computer-${c.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="font-medium">{c.name}</h2>
          <p className="text-sm text-subtle">
            {offline
              ? `${osOf(c.platform)} · last seen ${c.lastSeenAt ? dayOf(c.lastSeenAt) : 'never'}`
              : `${osOf(c.platform)} · ${c.agentsWorking > 0 ? `${c.agentsWorking} agents working` : 'idle'}`}
          </p>
        </div>
        <Badge tone={offline ? 'danger' : c.connected ? 'success' : 'neutral'}>
          {offline || !c.connected ? 'Offline' : 'Online'}
        </Badge>
      </div>
      {offline ? (
        <OfflinePanel c={c} />
      ) : (
        <dl className="mt-3 grid gap-1 text-sm">
          <Row
            label={W.privateSpace}
            value={sandbox ? (sandbox.state === 'ok' ? W.healthy : sandbox.detail) : W.checking}
          />
          {c.mine && <SafetyRow c={c} />}
          {c.runnerVersion && <Row label={W.app} value={c.runnerVersion} />}
          {disk && <Row label={W.disk} value={disk.detail} />}
        </dl>
      )}
      {c.preflight && c.preflight.checks.length > 0 && (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer">{W.checksHere}</summary>
          <ul className="mt-2 flex flex-col gap-1">
            {c.preflight.checks.map((r) => (
              <li key={r.id}>
                <span className="font-medium">{r.title}</span>
                <span className="text-subtle">
                  {' '}
                  · {r.state === 'ok' ? 'ok' : r.state === 'optional' ? 'off' : r.state.replace('_', ' ')} ·{' '}
                  {r.detail}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {c.canManage && !offline && (
        <div className="mt-3 flex flex-wrap gap-2">
          {c.mine ? (
            // the settings live on this computer and change only with its approval passkey: its owner asks for it
            <SafetyChoice
              workstationId={c.id}
              name={c.name}
              online={c.connected && !offline}
              summary={false}
            />
          ) : (
            <ButtonLink to={`/workstations/${c.id}/approvals`} size="sm">
              {W.safety}
            </ButtonLink>
          )}
        </div>
      )}
      {/* keyed by the prefix: it arrives after the card, and the choices start from it */}
      {c.canManage && <UninstallPanel key={cli ?? ''} c={c} cli={cli} />}
    </section>
  );
}

/** Board s-03 "Careful by default": the preset this computer last reported, or that it has not reported yet. */
function SafetyRow({ c }: { c: HealthComputer }) {
  const q = useWorkstationSafety(c.id);
  const state = q.data?.state ?? null;
  return (
    <Row
      testId={`safety-preset-${c.id}`}
      label={SAFETY_CHOICE_WORDS.settingsRow}
      value={
        q.isPending
          ? W.checking
          : q.isError
            ? W.couldNotCheck
            : state
              ? safetySettingsValue(state.preset)
              : SAFETY_STATE_WORDS.empty(c.name)
      }
    />
  );
}

function Row({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="flex justify-between gap-2" data-testid={testId}>
      <dt className="text-subtle">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

/** An offline computer (board s-04): since when, what waits for it, Try to reconnect and Move its work. */
export function OfflinePanel({ c }: { c: HealthComputer }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [moving, setMoving] = useState(false);
  const [watchUntil, setWatchUntil] = useState<number | null>(null);
  const targets = useBulkMoveTargets(c.canManage ? c.id : undefined);
  const list = (targets.data?.workstations ?? []).filter((t) => t.id !== c.id);
  const first = list[0];
  const kind = c.cloudKind ? 'server' : 'computer';
  const w = c.waiting;

  useEffect(() => {
    if (watchUntil === null) return;
    const t = setInterval(() => {
      if (Date.now() > watchUntil) {
        setWatchUntil(null);
        toast.info(W.noAnswer(c.name));
        return;
      }
      void qc.invalidateQueries({ queryKey: ['org-health'] });
    }, 10_000);
    return () => clearInterval(t);
  }, [watchUntil, qc, toast, c.name]);

  return (
    <div className="mt-3 flex flex-col gap-2" data-testid={`offline-${c.id}`}>
      <div className="rounded-[8px] bg-danger-fill/10 p-3 text-sm">
        <p className="font-medium">
          The {kind} stopped answering{c.lastSeenAt ? ` on ${dayOf(c.lastSeenAt)}` : ''}.
        </p>
        <p className="text-subtle">{W.mostOften}</p>
        {w?.places.map((p) =>
          p.environments.map((e) => (
            <p key={`${p.placeId}-${e.env}`}>
              {p.projectName}’s release to the {e.label} waits for it.{' '}
              {c.canManage && (
                <Link className="underline" to={`/p/${p.projectKey}/environments`}>
                  {W.chooseAnother}
                </Link>
              )}
            </p>
          )),
        )}
        {w && w.cards.length > 0 && (
          <p>
            {w.cards.length} {w.cards.length === 1 ? 'card waits' : 'cards wait'} for it:{' '}
            {w.cards.map((x) => x.ref).join(', ')}.
          </p>
        )}
        {w && w.agents.length > 0 && <p>{w.agents.map((a) => a.name).join(', ')} work here.</p>}
      </div>
      {watchUntil !== null && <p className="text-sm text-subtle">{W.waitingFor(c.name)}</p>}
      {c.canManage && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            onClick={() => {
              toast.info(reconnectStep(c));
              setWatchUntil(Date.now() + RECONNECT_WATCH_MS);
            }}
          >
            {W.reconnect}
          </Button>
          {(w?.agents.length ?? 0) > 0 &&
            (first ? (
              <Button onClick={() => setMoving(true)}>
                {list.length > 1 ? W.moveChoose : W.moveTo(first.name)}
              </Button>
            ) : targets.isSuccess ? (
              <p className="self-center text-sm text-subtle">{W.noTarget}</p>
            ) : null)}
        </div>
      )}
      {moving && (
        // mounted on open, so the target chosen here is the one the dialog starts with
        <MoveAllAgentsDialog
          source={{ id: c.id, name: c.name }}
          initialTargetId={first?.id}
          onClose={() => {
            setMoving(false);
            void qc.invalidateQueries({ queryKey: ['org-health'] });
          }}
        />
      )}
    </div>
  );
}
