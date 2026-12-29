import type { HealthComputer } from '@aom/shared';
import { checkIdOf, SAFETY_CHOICE_WORDS, SAFETY_STATE_WORDS, safetySettingsValue } from '@aom/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useBulkMoveTargets } from '../../api/queries/agent-move.ts';
import { useWorkstationSafety } from '../../api/queries/safety.ts';
import { formatDateTime } from '../../lib/time.ts';
import { MoveAllAgentsDialog } from '../agents/MoveAllAgentsDialog.tsx';
import { Button, ButtonLink, CheckingIndicator, useToast } from '../ui.tsx';
import { SafetyChoice } from '../workstations/SafetyChoice.tsx';
import type { CheckPhase } from './checkRun.ts';
import { settingUpLate } from './lines.ts';
import { HEALTH_WORDS as W } from './words.ts';

const OS: Record<string, string> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };
export const osOf = (p: string | null) => (p ? (OS[p] ?? p) : 'Computer');
/** How long "Try to reconnect" watches for the computer to come back. */
export const RECONNECT_WATCH_MS = 2 * 60_000;

/**
 * The service names the installer gives the Guildwise app (apps/server/src/installer/templates: common.sh
 * DEDICATED_SERVICE, macos.sh LABEL and dedicated_label, linux.sh's own-account unit).
 */
export const LINUX_SYSTEM_SERVICE = 'guildwise-runner';
export const LINUX_OWN_SERVICE = 'aom-runner';
export const MAC_LABEL = 'com.guildwisehq.runner';

const linuxSystem = (instance: string | null) =>
  `sudo systemctl restart ${LINUX_SYSTEM_SERVICE}${instance ? `-${instance}` : ''}`;
const linuxOwn = `systemctl --user restart ${LINUX_OWN_SERVICE}`;
const macSystem = (instance: string | null) =>
  `sudo launchctl kickstart -k system/${MAC_LABEL}${instance ? `.${instance}` : ''}`;
const macOwn = `launchctl kickstart -k gui/$(id -u)/${MAC_LABEL}`;

/**
 * The step that starts Guildwise again on a computer: the command for how it is installed, as it reported when it last
 * connected. When that is not known, both forms, with which is which; never a guess.
 */
export function reconnectStep(c: Pick<HealthComputer, 'platform' | 'cloudKind' | 'install'>): string {
  if (c.cloudKind === 'codespaces') return 'Start it again from Computers > Cloud computers.';
  const install = c.install ?? null;
  if (c.platform === 'win32' || install?.kind === 'wsl')
    return 'Sign in to the PC; Guildwise starts with it.';
  if (c.platform === 'darwin') {
    if (install?.kind === 'system') return `On the Mac, run: ${macSystem(install.instance)}`;
    if (install?.kind === 'own') return `On the Mac, run: ${macOwn}`;
    return `On the Mac, run: ${macSystem(null)} (the usual install; a named install adds .<name>). If the Guildwise app runs as your own user: ${macOwn}`;
  }
  if (!c.platform)
    return `Restart the Guildwise app on the computer. Linux: ${linuxSystem(null)} (or ${linuxOwn} if it runs as your own user). Mac: ${macSystem(null)} (or ${macOwn} if it runs as your own user).`;
  if (install?.kind === 'system') return `On the computer, run: ${linuxSystem(install.instance)}`;
  if (install?.kind === 'own') return `On the computer, run: ${linuxOwn}`;
  return `On the computer, run: ${linuxSystem(null)} (the usual install; a named install is ${LINUX_SYSTEM_SERVICE}-<name>). If the Guildwise app runs as your own user: ${linuxOwn}`;
}

export function dayOf(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

/** The summary rows of an online computer (board s-03): private space, safety preset, app version, disk. */
export function HealthRows({ c }: { c: HealthComputer }) {
  const record = (id: string) => c.preflight?.checks.find((r) => checkIdOf(r.id) === id);
  const sandbox = record('sandbox');
  const disk = record('free-disk');
  return (
    <dl className="mt-3 grid gap-1 text-sm">
      <Row
        label={W.privateSpace}
        value={sandbox ? (sandbox.state === 'ok' ? W.healthy : sandbox.detail) : W.checking}
      />
      {c.mine && <SafetyRow c={c} />}
      {c.runnerVersion && <Row label={W.app} value={c.runnerVersion} />}
      {disk && <Row label={W.disk} value={disk.detail} />}
    </dl>
  );
}

/** The Safety settings entry: the sheet on the caller's own computer, else that computer's Approvals page. */
export function SafetyButton({ c, offline }: { c: HealthComputer; offline: boolean }) {
  if (!c.canManage || offline) return null;
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {c.mine ? (
        // the settings live on this computer and change only with its approval passkey: its owner asks for it
        <SafetyChoice workstationId={c.id} name={c.name} online={c.connected && !offline} summary={false} />
      ) : (
        <ButtonLink to={`/settings/computers/${c.id}/approvals`} size="sm">
          {W.safety}
        </ButtonLink>
      )}
    </div>
  );
}

/**
 * Why no checks have arrived yet, and when they are expected. `phase` (from `useCheckPhases`): `no_answer` once the web
 * stopped waiting for the computer's answer, though the server still says it is checking.
 */
export function noChecksLine(
  c: HealthComputer,
  now: number,
  phase?: CheckPhase,
): { text: string; overdue: boolean } {
  if (c.preflightSupport === 'unsupported') return { text: W.checksTooOld(c.name), overdue: false };
  if (!c.connected || c.preflightSupport === 'unknown')
    return { text: W.checksAfterConnect(c.name), overdue: false };
  const expected = c.checksExpectedAt ?? null;
  if (c.check.state === 'timed_out' || (c.check.state === 'checking' && phase === 'no_answer'))
    return { text: W.checksNoAnswer(c.name, formatDateTime(c.check.requestedAt)), overdue: true };
  if (c.check.state === 'checking')
    return { text: W.checksRunning(c.name, formatDateTime(expected ?? c.check.requestedAt)), overdue: false };
  if (expected && new Date(expected).getTime() > now)
    return { text: W.checksExpected(formatDateTime(expected)), overdue: false };
  return {
    text: expected ? W.checksOverdue(formatDateTime(expected)) : W.checksOverdueUnknown,
    overdue: true,
  };
}

/**
 * "Checks on this computer": the last records, or why none have arrived and when they are expected. `phase`: while the
 * computer runs a check it shows the Checking indicator (announced), after the web time-out that it has not answered.
 */
export function ChecksBlock({ c, phase = 'idle' }: { c: HealthComputer; phase?: CheckPhase }) {
  const busy = phase === 'checking';
  if (c.preflight && c.preflight.checks.length > 0) {
    const next = c.checksExpectedAt;
    return (
      <div className="mt-3 text-sm" aria-busy={busy}>
        {busy && <CheckingIndicator className="mb-1" data-testid={`checks-checking-${c.id}`} />}
        {phase === 'no_answer' && (
          <p className="mb-1" data-testid={`checks-no-answer-${c.id}`}>
            {W.notAnswered}{' '}
            <Link className="underline" to="/settings">
              {W.checksAgainFrom}
            </Link>
          </p>
        )}
        <details data-testid={`checks-${c.id}`}>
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
          {next && <p className="mt-1 text-xs text-subtle">{W.checksNext(formatDateTime(next))}</p>}
        </details>
      </div>
    );
  }
  const line = noChecksLine(c, Date.now(), phase);
  return (
    <p className="mt-3 text-sm" data-testid={`checks-none-${c.id}`} aria-busy={busy}>
      {busy && <CheckingIndicator className="mr-2 align-middle" data-testid={`checks-checking-${c.id}`} />}
      <span className="font-medium">{W.checksHere}</span>
      <span className="text-subtle">
        {' '}
        · {line.text}
        {line.overdue && (
          <>
            {' '}
            <Link className="underline" to="/settings">
              {W.checksAgainFrom}
            </Link>
          </>
        )}
      </span>
    </p>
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

/**
 * A computer that was linked but never connected yet (first install still running): a plain waiting text, no buttons.
 * After 30 minutes from linking, one more line asks to run the setup command again.
 */
export function SettingUpPanel({ c }: { c: HealthComputer }) {
  return (
    <div className="mt-3 rounded-[8px] bg-sunken p-3 text-sm" data-testid={`setting-up-${c.id}`}>
      <p>{W.settingUp}</p>
      {settingUpLate(c, Date.now()) && (
        <p className="mt-1 text-subtle" data-testid={`setting-up-late-${c.id}`}>
          {W.settingUpLate}
        </p>
      )}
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
