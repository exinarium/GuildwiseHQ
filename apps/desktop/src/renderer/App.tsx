import { useEffect, useState } from 'react';
import type { ControllerState } from '../core/controller.ts';
import type { OsKind } from '../core/elevate.ts';
import type { LinkView } from '../core/link-pairing.ts';
import type { CheckLine, StepLine } from '../core/setup-steps.ts';
import { stateWords } from '../core/tray-model.ts';
import type { UpdateView } from '../core/update/updater.ts';
import { connectedWords, linkWords, passkeyWords, updateWords, WORDS } from '../core/words.ts';

export interface Bridge {
  getState(): Promise<{ state: ControllerState; os: OsKind; defaultServer: string; version?: string }>;
  subscribe(fn: (s: ControllerState) => void): () => void;
  fix(selection: string): Promise<void>;
  /** Creates the approval passkey (the runner's link opens in the default browser). */
  passkey?(): Promise<void>;
  runner(verb: 'start' | 'stop' | 'restart'): Promise<void>;
  install(server: string, code?: string): Promise<void>;
  pair(server: string, code: string): Promise<{ ok: boolean; detail: string } | undefined>;
  /** The answer to "Connect this computer to {host}?" for a download link. */
  link(decision: 'connect' | 'cancel'): Promise<void>;
  /** The app's own update: restart into a ready one, check now, or read the current view. */
  update?(action: 'restart' | 'check' | 'view'): Promise<UpdateView | undefined>;
  onUpdate?(fn: (v: UpdateView) => void): () => void;
}

const ICON: Record<CheckLine['state'], string> = {
  ok: '✓',
  running: '…',
  needs_you: '→',
  failed: '✗',
  waiting: '',
  not_checked: '',
};

export function Line({ line, onFix }: { line: CheckLine; onFix: (id: string) => void }) {
  return (
    <li className={`line line-${line.state}`}>
      <span className="icon" role="img" aria-label={line.stateLabel}>
        {ICON[line.state]}
      </span>
      <div className="text">
        <div className="title">{line.title}</div>
        {line.detail && <div className="detail">{line.detail}</div>}
        {line.callout && (
          <div className="callout" role="alert">
            <strong>{line.callout.title}</strong> {line.callout.body}
          </div>
        )}
      </div>
      {line.button && (
        <button type="button" onClick={() => onFix(line.id)}>
          {line.button === 'fix'
            ? WORDS.fix
            : line.button === 'try-again'
              ? WORDS.tryAgain
              : WORDS.tryAgainAdmin}
        </button>
      )}
    </li>
  );
}

export function Step({
  step,
  onFix,
  onPasskey = () => {},
  os = 'linux',
}: {
  step: StepLine;
  onFix: (id: string) => void;
  onPasskey?: () => void;
  os?: OsKind;
}) {
  return (
    <li className={`step line-${step.state}`}>
      <details open={step.open}>
        <summary>
          <span className="icon" role="img" aria-label={step.stateLabel}>
            {ICON[step.state]}
          </span>
          <span className="title">{step.title}</span>
          {step.detail && <span className="detail">{step.detail}</span>}
        </summary>
        <ul>
          {step.checks.map((c) => (
            <Line key={c.id} line={c} onFix={onFix} />
          ))}
        </ul>
      </details>
      {step.callout && (
        <div className="callout" role="alert">
          <strong>{step.callout.title}</strong> {step.callout.body}
        </div>
      )}
      {(step.button === 'create-passkey' || (step.step === 'passkey' && step.button === 'try-again')) && (
        <button type="button" className="primary" onClick={onPasskey}>
          {step.button === 'create-passkey' ? passkeyWords.create(os) : passkeyWords.retry}
        </button>
      )}
    </li>
  );
}

/** "Server address", "Pairing code", "Connect"; the slot above it is where link pairing goes. */
export function PairPanel({
  defaultServer,
  submitLabel,
  onSubmit,
  link = null,
  computer = '',
  onLinkDecision = () => {},
}: {
  defaultServer: string;
  submitLabel: string;
  onSubmit: (server: string, code: string) => void;
  link?: LinkView | null;
  computer?: string;
  onLinkDecision?: (d: 'connect' | 'cancel') => void;
}) {
  const [server, setServer] = useState(defaultServer);
  const [code, setCode] = useState('');
  return (
    <form
      className="pair"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(server, code);
      }}
    >
      <LinkPairingSlot link={link} computer={computer} onDecision={onLinkDecision} />
      <label>
        {WORDS.serverAddress}
        <input value={server} onChange={(e) => setServer(e.target.value)} />
      </label>
      <label>
        {WORDS.pairingCode}
        <input value={code} autoComplete="off" onChange={(e) => setCode(e.target.value)} />
      </label>
      <button type="submit" className="primary">
        {submitLabel}
      </button>
    </form>
  );
}

/**
 * Pairing by the download link: waiting, asking about an unknown server, connecting, or failed with the code below as
 * the way on. Nothing without a link. The token is never here: only the host.
 */
export function LinkPairingSlot({
  link,
  computer,
  onDecision,
}: {
  link: LinkView | null;
  computer: string;
  onDecision: (d: 'connect' | 'cancel') => void;
}) {
  if (!link) return null;
  if (link.state === 'confirm')
    return (
      <div className="link link-confirm" data-testid="link-confirm">
        <p>
          <strong>{linkWords.confirm(link.host)}</strong> {WORDS.linkConfirmBody}
        </p>
        <button type="button" className="primary" onClick={() => onDecision('connect')}>
          {WORDS.connect}
        </button>
        <button type="button" onClick={() => onDecision('cancel')}>
          {WORDS.cancel}
        </button>
      </div>
    );
  if (link.state === 'failed')
    return (
      <div className="callout link link-failed" role="alert" data-testid="link-failed">
        <strong>{linkWords.failed(link.reason ?? 'unknown')}</strong> {WORDS.linkFallback}
      </div>
    );
  if (link.state === 'already')
    return (
      <p className="link" data-testid="link-already">
        {linkWords.already(computer)}
      </p>
    );
  return (
    <p className="link" data-testid="link-waiting">
      {link.state === 'pairing' ? WORDS.linkPairing : linkWords.waiting(link.host)}
    </p>
  );
}

export function SetupWindow({
  state,
  os,
  defaultServer,
  bridge,
}: {
  state: ControllerState;
  os: OsKind;
  defaultServer: string;
  bridge: Bridge;
}) {
  const { view, phase, banner, status } = state;
  const fix = (id: string) => void bridge.fix(id);
  if (view.connected && status && phase === 'ready') {
    const w = connectedWords(os, status.computerName);
    return (
      <main>
        <h1>{w.title}</h1>
        <p>{w.body}</p>
        {status.organizations.some((o) => o.connected) && <p className="online">{WORDS.online}</p>}
        <RunnerBar state={state} bridge={bridge} />
      </main>
    );
  }
  return (
    <main>
      <header>
        <h1>{WORDS.windowTitle}</h1>
        {view.fixAll && !state.busy && (
          <button type="button" onClick={() => void bridge.fix('all')}>
            {WORDS.fixAll}
          </button>
        )}
      </header>
      {banner && (
        <div className="callout" role="alert">
          <strong>{banner.title}</strong> {banner.body}
        </div>
      )}
      {os === 'win32' && phase === 'installing' && <p className="note">{WORDS.installNoteWindows}</p>}
      <ul className="steps">
        {view.steps.map((s) => (
          <Step key={s.id} step={s} onFix={fix} os={os} onPasskey={() => void bridge.passkey?.()} />
        ))}
      </ul>
      {view.more.length > 0 && (
        <details open={view.moreOpen}>
          <summary>{WORDS.moreChecks}</summary>
          <ul>
            {view.more.map((c) => (
              <Line key={c.id} line={c} onFix={fix} />
            ))}
          </ul>
        </details>
      )}
      {phase === 'not-installed' ? (
        <PairPanel
          key={state.link?.server ?? 'default'}
          defaultServer={state.link?.server ?? defaultServer}
          submitLabel={banner?.retry === 'install' ? WORDS.tryAgainAdmin : WORDS.setUp}
          onSubmit={(server, code) => void bridge.install(server, code || undefined)}
          link={state.link}
          computer={status?.computerName ?? ''}
          onLinkDecision={(d) => void bridge.link(d)}
        />
      ) : (
        <>
          {!status?.paired && phase === 'ready' && (
            <PairPanel
              key={state.link?.server ?? 'default'}
              defaultServer={state.link?.server ?? defaultServer}
              submitLabel={WORDS.connect}
              onSubmit={(s, c) => void bridge.pair(s, c)}
              link={state.link}
              computer={status?.computerName ?? ''}
              onLinkDecision={(d) => void bridge.link(d)}
            />
          )}
          {status?.paired && state.link?.state === 'already' && (
            <p className="link" data-testid="link-already">
              {linkWords.already(status.computerName)}
            </p>
          )}
          <RunnerBar state={state} bridge={bridge} />
        </>
      )}
    </main>
  );
}

export function RunnerBar({ state, bridge }: { state: ControllerState; bridge: Bridge }) {
  const s = state.service;
  const runs = s.state === 'running' || s.state === 'connecting';
  return (
    <footer className={`runner runner-${s.state}`}>
      <span>{stateWords(s)}</span>
      {s.state === 'failed' && (
        <span className="detail">{s.startupRefused ? WORDS.failedStartup : WORDS.failedOther}</span>
      )}
      <button type="button" disabled={state.busy} onClick={() => void bridge.runner(runs ? 'stop' : 'start')}>
        {runs ? WORDS.stop : WORDS.start}
      </button>
      <button type="button" disabled={state.busy} onClick={() => void bridge.runner('restart')}>
        {WORDS.restart}
      </button>
    </footer>
  );
}

/** The day an update was applied, in the person's own date format. */
export const appliedDate = (at: string): string =>
  new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

/** The update banner (design 6.5, undrawn): ready, refused or failed; the applied line for a week; else nothing. */
export function UpdateBanner({
  view,
  os,
  current,
  bridge,
}: {
  view: UpdateView;
  os: OsKind;
  current: string;
  bridge: Bridge;
}) {
  if (view.state === 'ready')
    return (
      <section className="banner update-ready" role="status">
        <strong>{WORDS.updateReadyTitle}</strong> <span>{updateWords.ready(os, view.version)}</span>
        <button type="button" onClick={() => void bridge.update?.('restart')}>
          {os === 'linux' ? WORDS.installNow : WORDS.restartNow}
        </button>
      </section>
    );
  if (view.state === 'refused')
    return (
      <section className="banner update-refused" role="alert">
        <strong>{WORDS.updateRefusedTitle}</strong> <span>{updateWords.refused(current)}</span>
        <button type="button" onClick={() => void bridge.update?.('check')}>
          {WORDS.checkAgain}
        </button>
      </section>
    );
  if (view.state === 'failed')
    return (
      <section className="banner update-failed" role="alert">
        <strong>{WORDS.updateFailedTitle}</strong> <span>{updateWords.failed('', current).trim()}</span>
        <button type="button" onClick={() => void bridge.update?.('check')}>
          {WORDS.tryAgain}
        </button>
      </section>
    );
  if (view.state !== 'idle') return null;
  const applied = view.applied && (
    <p className="detail update-applied" role="status">
      {updateWords.applied(view.applied.version, appliedDate(view.applied.at))}
    </p>
  );
  if (view.paused)
    return (
      <>
        {applied}
        <p className="detail">{WORDS.updatesPaused}</p>
      </>
    );
  return applied || null;
}

export function App({ bridge }: { bridge: Bridge }) {
  const [boot, setBoot] = useState<{
    state: ControllerState;
    os: OsKind;
    defaultServer: string;
    version?: string;
  } | null>(null);
  useEffect(() => {
    void bridge.getState().then(setBoot);
    return bridge.subscribe((state) => setBoot((b) => (b ? { ...b, state } : b)));
  }, [bridge]);
  const [update, setUpdate] = useState<UpdateView>({ state: 'unmanaged' });
  useEffect(() => {
    void bridge.update?.('view').then((v) => v && setUpdate(v));
    return bridge.onUpdate?.(setUpdate);
  }, [bridge]);
  if (!boot) return null;
  return (
    <>
      <UpdateBanner view={update} os={boot.os} current={boot.version ?? ''} bridge={bridge} />
      <SetupWindow state={boot.state} os={boot.os} defaultServer={boot.defaultServer} bridge={bridge} />
      {boot.version && <p className="about">{updateWords.about(boot.version)}</p>}
    </>
  );
}
