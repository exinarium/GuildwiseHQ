import type { IntegrationStatus, WorkstationIntegrationsResponse } from '@aom/shared';
import { useEffect, useReducer, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import {
  computerWaitKey,
  integrationErrorMessage,
  useBeginIntegrationSession,
  useCancelIntegrationSession,
  useConnectIntegration,
  useInstallRuntime,
  useIntegrationRequest,
  useIntegrationWorkstations,
  useSendSessionInput,
  useWorkstationIntegrations,
} from '../../api/queries/integrations.ts';
import { AccountCapacity } from '../../components/ai-capacity/AccountCapacity.tsx';
import { WaitStatus } from '../../components/ui/WaitStatus.tsx';
import { Button, TextInput } from '../../components/ui.tsx';
import { sealIntegration } from '../../lib/runner-seal.ts';
import { newId } from '../../lib/secure.ts';
import { settingsLink } from '../../lib/service-home.ts';
import { useWaitTimeout } from '../../lib/useAnswerWait.ts';
import {
  foundOffer,
  mainStatus,
  needsInstall,
  type Phase,
  PROVIDER_KIND,
  reduce,
  signInMethodOf,
} from './flow.ts';
import { DRAWN, PROVIDER_NAMES, type ProviderId, RUNTIME_NAMES, UNDRAWN } from './words.ts';

const SCOPE_OF = { claude: 'claude-code', chatgpt: 'codex', gemini: 'gemini' } as const;

/**
 * Where "Next: connect your code" goes after a sign-in: Settings > Code hosting for that computer. It is also the code
 * step of the setup page during first setup (the setup hub links its code step there).
 */
export const nextAfterSignIn = (workstationId?: string | null): string =>
  settingsLink('code', { computer: workstationId });

const safeUrl = (raw: string | undefined): string | null => {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
};

/**
 * "Sign in to your AI" (`/start/ai`, boards fr-12, fr-13, fr-14). The runner does the work on the computer: it starts the
 * provider's own sign-in for itself, installs a missing runtime, and keeps any key. This page only shows the states.
 */
export function AiSignIn() {
  const [params, setParams] = useSearchParams();
  const list = useIntegrationWorkstations();
  const workstations = list.data?.workstations ?? [];
  const wsId = params.get('workstation') ?? workstations[0]?.id;
  const data = useWorkstationIntegrations(wsId);
  const navigate = useNavigate();
  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-6 p-6">
      <header className="flex items-center justify-between">
        <span className="font-semibold">Guildwise</span>
        <Button
          variant="secondary"
          onClick={() => navigate(wsId ? settingsLink('ai', { computer: wsId }) : '/')}
        >
          {DRAWN.saveAndClose}
        </Button>
      </header>
      {workstations.length > 1 && (
        <label className="flex items-center gap-2 text-sm">
          {UNDRAWN.signInOn}
          <select
            className="rounded border px-2 py-1"
            value={wsId}
            onChange={(e) => setParams({ workstation: e.target.value })}
          >
            {workstations.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {list.isSuccess && workstations.length === 0 && <p>{UNDRAWN.noComputer}</p>}
      {data.data && wsId && <AiSignInScreen workstationId={wsId} data={data.data} />}
    </div>
  );
}

export function AiSignInScreen({
  workstationId,
  data,
}: {
  workstationId: string;
  data: WorkstationIntegrationsResponse;
}) {
  const [phase, dispatch] = useReducer(reduce, { name: 'idle' } as Phase);
  const [error, setError] = useState<string | null>(null);
  const computer = data.workstation.name;
  const install = useInstallRuntime(workstationId);
  const begin = useBeginIntegrationSession(workstationId);
  const statuses = data.integrations;

  const startSignIn = async (provider: ProviderId) => {
    setError(null);
    const s = mainStatus(statuses, provider);
    try {
      const r = await begin.mutateAsync({
        kind: PROVIDER_KIND[provider],
        instance: '',
        method: signInMethodOf(s, provider),
      });
      dispatch({ type: 'session_started', provider, sessionId: r.id });
    } catch (e) {
      dispatch({ type: 'fail', provider, why: 'signin', reason: integrationErrorMessage(e) });
    }
  };

  const start = async (provider: ProviderId) => {
    setError(null);
    const s = mainStatus(statuses, provider);
    if ((provider === 'claude' || provider === 'chatgpt') && needsInstall(s)) {
      const requestId = newId();
      try {
        await install.mutateAsync({ requestId, kind: provider === 'claude' ? 'claude-code' : 'codex' });
        dispatch({ type: 'install_started', provider, requestId });
      } catch (e) {
        dispatch({ type: 'fail', provider, why: 'install', reason: integrationErrorMessage(e) });
      }
      return;
    }
    await startSignIn(provider);
  };

  if (!data.runner.connected) return <p role="alert">{UNDRAWN.offline(computer)}</p>;

  switch (phase.name) {
    case 'installing':
      return (
        <Installing
          workstationId={workstationId}
          requestId={phase.requestId}
          label={UNDRAWN.installing(RUNTIME_NAMES[phase.provider], computer)}
          onDone={() => void startSignIn(phase.provider)}
          onState={(state, err) => dispatch({ type: 'request', state, error: err })}
        />
      );
    case 'browser':
      return (
        <Browser
          key={phase.sessionId}
          workstationId={workstationId}
          data={data}
          provider={phase.provider}
          sessionId={phase.sessionId}
          onState={(state, status, err) => dispatch({ type: 'request', state, status, error: err })}
          onRetry={() => void startSignIn(phase.provider)}
        />
      );
    case 'key':
    case 'saving_key':
      return (
        <KeyDialog
          workstationId={workstationId}
          data={data}
          requestId={phase.name === 'saving_key' ? phase.requestId : null}
          onSent={(provider, requestId) => dispatch({ type: 'key_sent', provider, requestId })}
          onState={(state, status, err) => dispatch({ type: 'request', state, status, error: err })}
          onCancel={() => dispatch({ type: 'reset' })}
          onRetry={() => dispatch({ type: 'open_key' })}
        />
      );
    case 'done':
      return (
        <Done
          workstationId={workstationId}
          provider={phase.provider}
          status={phase.status ?? mainStatus(statuses, phase.provider) ?? null}
          computer={computer}
          onAnother={() => dispatch({ type: 'reset' })}
        />
      );
    case 'failed': {
      const p = PROVIDER_NAMES[phase.provider];
      const title =
        phase.why === 'install'
          ? UNDRAWN.installFailed(RUNTIME_NAMES[phase.provider], computer)
          : phase.why === 'expired'
            ? UNDRAWN.expired(p)
            : phase.why === 'cancelled'
              ? UNDRAWN.cancelled(p)
              : UNDRAWN.signInFailed(p);
      return (
        <section className="flex flex-col gap-3" role="alert">
          <h1 className="text-xl font-semibold">{title}</h1>
          {phase.reason && <p className="text-sm">{phase.reason}</p>}
          <div className="flex gap-2">
            <Button onClick={() => void start(phase.provider)}>{UNDRAWN.tryAgain}</Button>
            {phase.why !== 'install' && (
              <Button variant="secondary" onClick={() => dispatch({ type: 'reset' })}>
                {UNDRAWN.somethingElse}
              </Button>
            )}
          </div>
        </section>
      );
    }
    default:
      return (
        <Idle
          statuses={statuses}
          onStart={(p) => void start(p)}
          onKey={() => dispatch({ type: 'open_key' })}
          busy={begin.isPending || install.isPending}
          error={error}
        />
      );
  }
}

function Idle({
  statuses,
  onStart,
  onKey,
  busy,
  error,
}: {
  statuses: IntegrationStatus[];
  onStart: (p: ProviderId) => void;
  onKey: () => void;
  busy: boolean;
  error: string | null;
}) {
  const offer = foundOffer(statuses);
  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{DRAWN.title}</h1>
      <p>{DRAWN.lead}</p>
      {offer?.status.found && (
        <div className="flex flex-col gap-2 rounded border p-4" data-testid="found">
          <p className="font-medium">{DRAWN.found(RUNTIME_NAMES[offer.provider])}</p>
          {(offer.status.found.label || offer.status.found.plan) && (
            <p className="text-sm">{DRAWN.foundAccount(offer.status.found.label, offer.status.found.plan)}</p>
          )}
          <div>
            <Button disabled={busy} onClick={() => onStart(offer.provider)}>
              {DRAWN.useThis}
            </Button>
          </div>
          <p className="text-sm">{DRAWN.foundNote(RUNTIME_NAMES[offer.provider])}</p>
        </div>
      )}
      <p className="text-xs font-semibold uppercase">{DRAWN.orElse}</p>
      <ul className="flex flex-col gap-2">
        {DRAWN.rows.map((row) => (
          <li key={row.id} className="flex items-center justify-between rounded border p-3">
            <span>
              <span className="block font-medium">{row.name}</span>
              <span className="block text-sm">{row.plan}</span>
            </span>
            <Button
              variant="secondary"
              disabled={busy}
              aria-label={`${row.action}: ${row.name}`}
              onClick={() => (row.id === 'key' ? onKey() : onStart(row.id))}
            >
              {row.action}
            </Button>
          </li>
        ))}
      </ul>
      {error && <p role="alert">{error}</p>}
      <p className="text-sm">
        {DRAWN.rules}{' '}
        <Link to="/ai/plans" className="underline">
          {DRAWN.seePlans}
        </Link>
      </p>
    </section>
  );
}

function Installing({
  workstationId,
  requestId,
  label,
  onDone,
  onState,
}: {
  workstationId: string;
  requestId: string;
  label: string;
  onDone: () => void;
  onState: (state: string, error: string | null) => void;
}) {
  const req = useIntegrationRequest(workstationId, requestId);
  const state = req.data?.state;
  const fired = useRef(false);
  useEffect(() => {
    if (!state || fired.current) return;
    if (state === 'done' && !req.data?.error) {
      fired.current = true;
      onDone();
    } else if (state === 'failed' || state === 'expired') {
      fired.current = true;
      onState(state, req.data?.error ?? null);
    }
  }, [state, req.data?.error, onDone, onState]);
  return (
    // No web time-out here: a runtime download takes minutes and a second install must not start; the request's own
    // expiry ends it as a failure with its own "Try again".
    <section className="flex items-center gap-2">
      <WaitStatus phase="waiting" label={label} data-testid="ai-install-status" />
    </section>
  );
}

function Browser({
  workstationId,
  data,
  provider,
  sessionId,
  onState,
  onRetry,
}: {
  workstationId: string;
  data: WorkstationIntegrationsResponse;
  provider: ProviderId;
  sessionId: string;
  onState: (state: string, status: IntegrationStatus | null, error: string | null) => void;
  /** Begins a new sign-in after the stuck one was cancelled. */
  onRetry: () => void;
}) {
  const p = PROVIDER_NAMES[provider];
  const req = useIntegrationRequest(workstationId, sessionId);
  const send = useSendSessionInput(workstationId, sessionId);
  const [code, setCode] = useState('');
  const [attempt, setAttempt] = useState(0);
  const opened = useRef(false);
  /** The session's updatedAt when the last code was sent; any later update is the computer's answer. */
  const sentAt = useRef<string | null>(null);
  const d = req.data;
  const sentState = sentAt.current !== null && d?.state === 'awaiting_code' && d.updatedAt === sentAt.current;
  // the time-out only while the computer must act (the person may take minutes on the provider's page)
  // a pasted code is sent to the computer, so the wait for it to take the code is a computer wait too,
  // until the session changes (even a rejected code puts the person back at the code field)
  const browserLate = useWaitTimeout(
    sentState ? `${sessionId}:sent:${attempt}` : computerWaitKey(sessionId, d?.state ?? 'starting'),
  );
  const cancel = useCancelIntegrationSession(workstationId, sessionId);
  // the server refuses a second live sign-in for the same provider, so the stuck one is cancelled first
  const tryAgain = async () => {
    try {
      await cancel.mutateAsync();
    } catch {
      // the session may have ended already; the new sign-in is what matters
    }
    onRetry();
  };
  const url = safeUrl(d?.prompt?.url);
  useEffect(() => {
    if (url && !opened.current) {
      opened.current = true;
      window.open(url, '_blank', 'noopener');
    }
  }, [url]);
  useEffect(() => {
    if (d && ['connected', 'done', 'failed', 'expired', 'cancelled'].includes(d.state))
      onState(d.state, d.status, d.error);
  }, [d, onState]);
  const submit = async () => {
    if (!data.key || !code.trim()) return;
    const next = attempt + 1;
    const envelope = await sealIntegration({
      key: data.key,
      serverTime: data.serverTime,
      workstationId,
      ref: `${sessionId}:${next}`,
      kind: PROVIDER_KIND[provider],
      instance: '',
      op: 'input',
      fields: { value: code.trim() },
    });
    setCode('');
    sentAt.current = d?.updatedAt ?? '';
    setAttempt(next);
    try {
      await send.mutateAsync(envelope);
    } catch (e) {
      // not sent: the person is back at the code field, so there is nothing to wait for
      sentAt.current = null;
      throw e;
    }
  };
  return (
    <section className="flex flex-col gap-3">
      <h1 className="text-2xl font-semibold">{DRAWN.finishIn(p)}</h1>
      <p>{DRAWN.finishLead(p)}</p>
      {d?.prompt?.urlHost && url && (
        <a href={url} target="_blank" rel="noopener noreferrer" className="underline">
          {d.prompt.urlHost}
        </a>
      )}
      {d?.prompt?.userCode && <p>{UNDRAWN.deviceCode(p, d.prompt.userCode)}</p>}
      {d?.state === 'awaiting_code' && (
        <div className="flex items-end gap-2">
          <TextInput
            label={UNDRAWN.pasteCode(p)}
            value={code}
            autoComplete="off"
            onChange={(e) => setCode(e.target.value)}
          />
          <Button onClick={() => void submit()} disabled={!code.trim() || send.isPending}>
            {UNDRAWN.continue}
          </Button>
        </div>
      )}
      <WaitStatus
        phase={browserLate ? 'no_answer' : 'waiting'}
        label={DRAWN.waitingFor(p)}
        computer={data.workstation.name}
        onTryAgain={() => void tryAgain()}
        data-testid="ai-browser-status"
      />
    </section>
  );
}

function KeyDialog({
  workstationId,
  data,
  requestId,
  onSent,
  onState,
  onCancel,
  onRetry,
}: {
  workstationId: string;
  data: WorkstationIntegrationsResponse;
  requestId: string | null;
  onSent: (p: ProviderId, requestId: string) => void;
  onState: (state: string, status: IntegrationStatus | null, error: string | null) => void;
  onCancel: () => void;
  /** Back to the key form (the key was cleared on purpose and is typed again). */
  onRetry: () => void;
}) {
  const [provider, setProvider] = useState<'claude' | 'chatgpt'>('claude');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const connect = useConnectIntegration(workstationId);
  const req = useIntegrationRequest(workstationId, requestId);
  const d = req.data;
  useEffect(() => {
    if (d && ['done', 'failed', 'expired'].includes(d.state)) {
      if (d.state === 'done' && !d.error) onState(d.state, d.status, null);
      else setError(d.error ?? UNDRAWN.signInFailed(PROVIDER_NAMES[provider]));
    }
  }, [d, onState, provider]);
  const save = async () => {
    if (!data.key || !value.trim()) return;
    setError(null);
    const id = newId();
    const kind = PROVIDER_KIND[provider];
    try {
      const envelope = await sealIntegration({
        key: data.key,
        serverTime: data.serverTime,
        workstationId,
        ref: id,
        kind,
        instance: '',
        op: 'connect',
        method: 'api_key',
        fields: { apiKey: value.trim() },
      });
      setValue('');
      await connect.mutateAsync({ requestId: id, kind, instance: '', method: 'api_key', envelope });
      onSent(provider, id);
    } catch (e) {
      setError(integrationErrorMessage(e));
    }
  };
  const waiting = !!requestId && !error;
  const keyLate = useWaitTimeout(waiting ? requestId : null);
  return (
    <section className="flex flex-col gap-3">
      <h1 className="text-2xl font-semibold">{UNDRAWN.keyTitle}</h1>
      <fieldset className="flex flex-col gap-1">
        <label className="flex items-center gap-2">
          <input type="radio" checked={provider === 'claude'} onChange={() => setProvider('claude')} />
          {UNDRAWN.keyFor.claude}
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" checked={provider === 'chatgpt'} onChange={() => setProvider('chatgpt')} />
          {UNDRAWN.keyFor.chatgpt}
        </label>
        <Link to={settingsLink('ai', { computer: workstationId, service: 'keys' })} className="underline">
          {UNDRAWN.keyFor.other}
        </Link>
      </fieldset>
      <TextInput
        label={UNDRAWN.keyTitle}
        type="password"
        autoComplete="off"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <p className="text-sm">{UNDRAWN.keyNote(data.workstation.name)}</p>
      {error && <p role="alert">{error}</p>}
      <div className="flex gap-2">
        <Button onClick={() => void save()} disabled={!value.trim() || waiting || !data.key}>
          {UNDRAWN.saveKey}
        </Button>
        <Button variant="secondary" onClick={onCancel}>
          {UNDRAWN.somethingElse}
        </Button>
      </div>
      <WaitStatus
        phase={waiting ? (keyLate ? 'no_answer' : 'waiting') : 'idle'}
        label={DRAWN.waitingFor(PROVIDER_NAMES[provider])}
        computer={data.workstation.name}
        onTryAgain={onRetry}
        data-testid="ai-key-status"
      />
    </section>
  );
}

export function Done({
  workstationId,
  provider,
  status,
  computer,
  onAnother,
}: {
  workstationId?: string;
  provider: ProviderId;
  status: IntegrationStatus | null;
  computer: string;
  onAnother: () => void;
}) {
  const p = PROVIDER_NAMES[provider];
  const second = status?.keyEnding
    ? DRAWN.accountOn(DRAWN.keyEnding(status.keyEnding), computer)
    : status?.account
      ? DRAWN.accountOn(status.account, computer)
      : null;
  return (
    <section className="flex flex-col gap-3">
      <h1 className="text-2xl font-semibold">{DRAWN.signedInTitle(p)}</h1>
      <p>{DRAWN.storedOn(computer)}</p>
      <div className="flex items-center justify-between rounded border p-3">
        <span>
          <span className="block font-medium">{p}</span>
          {second && <span className="block text-sm">{second}</span>}
        </span>
        <span className="text-sm">{DRAWN.signedIn}</span>
      </div>
      <AccountCapacity scope={SCOPE_OF[provider]} workstationId={workstationId} />
      <div className="flex gap-2">
        <Link to={nextAfterSignIn(workstationId)} className="rounded bg-black px-3 py-2 text-white">
          {DRAWN.next}
        </Link>
        <Button variant="secondary" onClick={onAnother}>
          {DRAWN.addAnother}
        </Button>
      </div>
    </section>
  );
}
