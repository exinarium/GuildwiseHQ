import { OFFICE_TEXT, WIN_SETUP_TEXT } from '@aom/shared';
import { type ReactNode, useEffect, useState } from 'react';
// the web app's logo (mark and name), packed as files by Vite: the window's CSP allows no data: images
import logoDark from '../../../web/public/brand/logo-dark.svg';
import logoLight from '../../../web/public/brand/logo-light.svg';
import type { ControllerState, SavedCaView, ServerCaView } from '../core/controller.ts';
import type { OsKind } from '../core/elevate.ts';
import type { InvolvementStepView } from '../core/involvement-step.ts';
import type { LinkView } from '../core/link-pairing.ts';
import type { SafetyStepView } from '../core/safety-step.ts';
import type { CheckLine, StepLine } from '../core/setup-steps.ts';
import { stateWords } from '../core/tray-model.ts';
import type { UpdateView } from '../core/update/updater.ts';
import type { WinSetupView } from '../core/windows-flow.ts';
import {
  caWords,
  connectedWords,
  linkWords,
  passkeyWords,
  stepTitle,
  updateWords,
  WORDS,
} from '../core/words.ts';
import { type InvolvementAnswer, InvolvementChoice } from './InvolvementChoice.tsx';
import { MaintenanceNote } from './MaintenanceNote.tsx';
import { SafetyChoice } from './SafetyChoice.tsx';

export interface Bridge {
  getState(): Promise<{ state: ControllerState; os: OsKind; defaultServer: string; version?: string }>;
  subscribe(fn: (s: ControllerState) => void): () => void;
  fix(selection: string): Promise<void>;
  /** Creates the approval passkey (the runner's link opens in the default browser). */
  passkey?(): Promise<void>;
  /** A6: the one safety choice, the clicked preset only. */
  safety?(preset: 'balanced' | 'strict'): Promise<void>;
  /** The involvement question: the answer as clicked, or 'dismiss' for "Not now" (sends nothing). */
  involvement?(answer: InvolvementAnswer | 'dismiss'): Promise<void>;
  /** A later computer's answer to "Start without asking" for DevOps (row 2 on this computer only). */
  devopsOffer?(answer: 'auto' | 'ask'): Promise<void>;
  runner(verb: 'start' | 'stop' | 'restart'): Promise<void>;
  install(server: string, code?: string): Promise<void>;
  pair(server: string, code: string): Promise<{ ok: boolean; detail: string } | undefined>;
  /** The answer to "Connect this computer to {host}?" for a download link. */
  link(decision: 'connect' | 'cancel'): Promise<void>;
  /** A server with its own certificate authority: choose the file, say yes or cancel, or remove a saved one. */
  serverCa?(action: 'choose' | 'confirm' | 'cancel' | { remove: string }): Promise<void>;
  /** The app's own update: restart into a ready one, check now, or read the current view. */
  update?(action: 'restart' | 'check' | 'view'): Promise<UpdateView | undefined>;
  onUpdate?(fn: (v: UpdateView) => void): () => void;
  /** A button on the Windows setup screens (fr-04, fr-05, fr-09, fr-10). */
  windows?(action: WindowsButton): Promise<void>;
}

export type WindowsButton =
  | 'retry-admin'
  | 'check-again'
  | 'cancel'
  | 'restart-now'
  | 'later'
  | 'ask-it'
  | 'other-computer'
  | 'server'
  | 'office';

const ICON: Record<CheckLine['state'], string> = {
  ok: '✓',
  running: '…',
  needs_you: '→',
  failed: '✗',
  waiting: '',
  not_checked: '',
  optional: '–',
  warning: '!',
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
            : line.button === 'open'
              ? WORDS.open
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
  safety,
  onSafety = () => {},
  involvement,
  onInvolvement = () => {},
  onInvolvementNotNow = () => {},
  onDevopsOffer = () => {},
  devopsTooLate = false,
}: {
  step: StepLine;
  onFix: (id: string) => void;
  onPasskey?: () => void;
  os?: OsKind;
  safety?: SafetyStepView;
  onSafety?: (preset: 'balanced' | 'strict') => void;
  involvement?: InvolvementStepView;
  onInvolvement?: (a: InvolvementAnswer) => void;
  onInvolvementNotNow?: () => void;
  onDevopsOffer?: (a: 'auto' | 'ask') => void;
  devopsTooLate?: boolean;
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
      {step.step === 'safety' && safety && <SafetyChoice view={safety} onChoose={onSafety} />}
      {step.step === 'safety' && safety && <MaintenanceNote view={safety} />}
      {/* after the safety choice: an app-only line, not a step of the shared list */}
      {step.step === 'safety' && involvement && safety?.state !== 'choose' && (
        <InvolvementChoice
          view={involvement}
          os={os}
          tooLate={devopsTooLate}
          onChoose={onInvolvement}
          onNotNow={onInvolvementNotNow}
          onDevopsOffer={onDevopsOffer}
        />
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

/** One of the three Windows setup lines this flow moves (line 1, 2 and 3 of the six). */
function WinLine({
  title,
  state,
  detail,
  children,
}: {
  title: string;
  state: CheckLine['state'];
  detail?: string | null;
  children?: ReactNode;
}) {
  return (
    <li className={`step line-${state}`} data-state={state}>
      <span className="icon" role="img" aria-label={state}>
        {ICON[state]}
      </span>
      <div className="text">
        <div className="title">{title}</div>
        {detail && <div className="detail">{detail}</div>}
        {children}
      </div>
    </li>
  );
}

/** fr-09's guide: the 4 steps for this PC's maker and model, and the phone sentence when it was sent. */
export function GuideModal({ view, onDone }: { view: WinSetupView; onDone: () => void }) {
  const g = view.guide;
  if (!g) return null;
  return (
    <div className="scrim">
      <div className="modal" role="dialog" aria-modal="true" data-testid="win-guide">
        <h2>
          {g.displayName ? WIN_SETUP_TEXT.guide.title(g.displayName) : WIN_SETUP_TEXT.guide.titleGeneric}
        </h2>
        <ol>
          {g.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        {view.guideSent && (
          <div className="callout" data-tone="info">
            {WIN_SETUP_TEXT.guide.sentToPhone}
          </div>
        )}
        <button type="button" className="primary" onClick={onDone}>
          {WIN_SETUP_TEXT.guide.done}
        </button>
      </div>
    </div>
  );
}

/**
 * Windows setup (2.0 A5): line 1 "Check this PC", line 2 the Windows feature, line 3 the private space, with the drawn
 * fr-04 (the one prompt), fr-05 (the one restart), fr-09 (virtualization off) and fr-10 (no administrator rights)
 * callouts and their waiting and failed states.
 */
export function WindowsSetupPanel({
  view,
  bridge,
  guideOpen = false,
  onGuide = () => {},
  toast = null,
  onToast = () => {},
}: {
  view: WinSetupView;
  bridge: Bridge;
  guideOpen?: boolean;
  onGuide?: (open: boolean) => void;
  toast?: string | null;
  onToast?: (t: string | null) => void;
}) {
  const press = (a: WindowsButton) => void bridge.windows?.(a);
  const { phase, lines } = view;
  const v = OFFICE_TEXT.virtualization;
  const n = OFFICE_TEXT.noAdmin;
  return (
    <section className="windows-setup" data-testid="windows-setup" data-phase={phase}>
      <ul className="steps">
        <WinLine
          title={stepTitle('computer', 'win32')}
          state={lines.computer}
          detail={
            lines.computer === 'ok' ? view.computerDetail : phase === 'older-runner' ? view.detail : null
          }
        >
          {phase === 'no-admin' && (
            <div className="callout" role="alert" data-testid="fr-10" data-tone="warning">
              <strong>{n.title}</strong> {n.body}
              <ul className="options">
                <li>
                  <button
                    type="button"
                    onClick={() => {
                      press('ask-it');
                      onToast(WIN_SETUP_TEXT.itNote);
                    }}
                  >
                    {n.askIt}
                  </button>
                  <span className="detail">{n.askItDetail}</span>
                </li>
                <li>
                  <button type="button" onClick={() => press('other-computer')}>
                    {n.otherComputer}
                  </button>
                  <span className="detail">{n.otherComputerDetail}</span>
                </li>
                <li>
                  <button type="button" onClick={() => press('office')}>
                    {OFFICE_TEXT.office.title}
                  </button>
                  <span className="detail">{OFFICE_TEXT.office.detail}</span>
                </li>
              </ul>
              <button type="button" className="primary" onClick={() => press('retry-admin')}>
                {n.retry}
              </button>
            </div>
          )}
        </WinLine>
        <WinLine title={stepTitle('separation', 'win32')} state={lines.separation}>
          {phase === 'asking' && <p className="note">{WIN_SETUP_TEXT.askedOnce}</p>}
          {phase === 'virtualization-off' && (
            <div className="callout" role="alert" data-testid="fr-09" data-tone="warning">
              <strong>{v.title}</strong> {v.body}
              {view.guide?.displayName &&
                ` ${WIN_SETUP_TEXT.virtualization.foundModel(view.guide.displayName)}`}
              <ul className="options">
                <li>
                  <button type="button" onClick={() => onGuide(true)}>
                    {view.guide?.displayName ? v.showMeHowOn(view.guide.displayName) : v.showMeHow}
                  </button>
                  <span className="detail">
                    {view.guideSent
                      ? WIN_SETUP_TEXT.virtualization.showMeHowDetail
                      : WIN_SETUP_TEXT.virtualization.showMeHowDetailNotSent}
                  </span>
                </li>
                <li>
                  <button type="button" onClick={() => press('server')}>
                    {v.server}
                  </button>
                  <span className="detail">{v.serverDetail}</span>
                </li>
              </ul>
              <button type="button" className="primary" onClick={() => press('check-again')}>
                {v.retry}
              </button>
            </div>
          )}
          {phase === 'restart-needed' && (
            <div className="callout" role="alert" data-testid="fr-05" data-tone="info">
              <strong>{WIN_SETUP_TEXT.restart.title}</strong> {WIN_SETUP_TEXT.restart.body}
              <button type="button" className="primary" onClick={() => press('restart-now')}>
                {WIN_SETUP_TEXT.restart.now}
              </button>
              <button
                type="button"
                onClick={() => {
                  onToast(WIN_SETUP_TEXT.restart.laterToast);
                  press('later');
                }}
              >
                {WIN_SETUP_TEXT.restart.later}
              </button>
            </div>
          )}
          {phase === 'refused' && (
            <div className="callout" role="alert" data-testid="win-refused">
              <strong>{WORDS.refusedTitle}</strong> {WORDS.refusedBody}
              <button type="button" className="primary" onClick={() => press('retry-admin')}>
                {WORDS.tryAgainAdmin}
              </button>
            </div>
          )}
          {phase === 'failed' && (
            <div className="callout" role="alert" data-testid="win-failed">
              <strong>{WORDS.installFailed}</strong> {view.detail}
            </div>
          )}
        </WinLine>
        <WinLine title={stepTitle('private-space', 'win32')} state={lines.space} />
      </ul>
      {toast && (
        <p className="toast" role="status">
          {toast}
        </p>
      )}
      {guideOpen && <GuideModal view={view} onDone={() => onGuide(false)} />}
    </section>
  );
}

function WindowsSetup({ view, bridge }: { view: WinSetupView; bridge: Bridge }) {
  const [guideOpen, setGuideOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  return (
    <WindowsSetupPanel
      view={view}
      bridge={bridge}
      guideOpen={guideOpen}
      onGuide={setGuideOpen}
      toast={toast}
      onToast={setToast}
    />
  );
}

/** A server whose certificate this computer does not trust: the reason, and the one choice (never a way to skip). */
export function ServerCaPanel({
  view,
  onAction,
}: {
  view: ServerCaView;
  onAction: (a: 'choose' | 'confirm' | 'cancel') => void;
}) {
  if (view.state === 'checking')
    return (
      <p className="link" data-testid="server-ca-checking">
        {caWords.checking(view.host)}
      </p>
    );
  if (view.state === 'confirm')
    return (
      <div className="link link-confirm" data-testid="server-ca-confirm">
        <p>
          <strong>{caWords.confirm(view.host)}</strong>
        </p>
        <dl>
          <dt>{caWords.belongsTo}</dt>
          <dd>{view.subject}</dd>
          <dt>{caWords.validUntil}</dt>
          <dd>{view.validTo}</dd>
          <dt>{caWords.fingerprint}</dt>
          <dd>
            <code>{view.fingerprint256}</code>
          </dd>
        </dl>
        <p className="note">{caWords.compare}</p>
        <button type="button" className="primary" onClick={() => onAction('confirm')}>
          {caWords.trust(view.host)}
        </button>
        <button type="button" onClick={() => onAction('cancel')}>
          {caWords.cancel}
        </button>
      </div>
    );
  let text: string;
  if (view.state === 'refused') text = caWords.refused(view.reason, view.host, view.date);
  else if (view.state === 'expired') text = caWords.expired(view.host, view.expiredOn ?? '');
  else if (view.state === 'changed') text = caWords.changed(view.host);
  else text = caWords.untrusted(view.host);
  return (
    <div className="callout link" role="alert" data-testid={`server-ca-${view.state}`}>
      <strong>{text}</strong> {view.state === 'untrusted' && caWords.untrustedBody}
      <div>
        <button type="button" className="primary" onClick={() => onAction('choose')}>
          {caWords.choose}
        </button>
        <button type="button" onClick={() => onAction('cancel')}>
          {caWords.cancel}
        </button>
      </div>
    </div>
  );
}

/** The saved certificate authorities, each with its server, who it belongs to, its end date and fingerprint. */
export function SavedCas({
  saved,
  onRemove,
  now = new Date(),
}: {
  saved: SavedCaView[];
  onRemove: (origin: string) => void;
  now?: Date;
}) {
  if (saved.length === 0) return null;
  return (
    <details data-testid="saved-cas">
      <summary>{caWords.savedTitle}</summary>
      <ul>
        {saved.map((c) => (
          <li key={c.origin}>
            <strong>{new URL(c.origin).host}</strong>
            <dl>
              <dt>{caWords.belongsTo}</dt>
              <dd>{c.subject}</dd>
              <dt>{caWords.validUntil}</dt>
              <dd>
                {c.validTo.slice(0, 10)}
                {new Date(c.validTo) < now ? ` (${caWords.expiredMark})` : ''}
              </dd>
              <dt>{caWords.fingerprint}</dt>
              <dd>
                <code>{c.fingerprint256}</code>
              </dd>
            </dl>
            <button type="button" onClick={() => onRemove(c.origin)}>
              {caWords.remove}
            </button>
          </li>
        ))}
      </ul>
    </details>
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
  const savedCas = state.savedCas ?? [];
  const removeCa = (origin: string) => void bridge.serverCa?.({ remove: origin });
  if (view.connected && status && phase === 'ready') {
    const w = connectedWords(os, status.computerName);
    return (
      <main>
        <h1>{w.title}</h1>
        <p>{w.body}</p>
        {status.organizations.some((o) => o.connected) && <p className="online">{WORDS.online}</p>}
        <SavedCas saved={savedCas} onRemove={removeCa} />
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
      {os === 'win32' && state.windows ? (
        <WindowsSetup view={state.windows} bridge={bridge} />
      ) : (
        <>
          {os === 'win32' && phase === 'installing' && (
            <p className="note">{state.office ? OFFICE_TEXT.office.title : WORDS.installNoteWindows}</p>
          )}
          <ul className="steps">
            {view.steps.map((s) => (
              <Step
                key={s.id}
                step={s}
                onFix={fix}
                os={os}
                onPasskey={() => void bridge.passkey?.()}
                safety={state.safety}
                onSafety={(p) => void bridge.safety?.(p)}
                involvement={state.involvement}
                onInvolvement={(a) => void bridge.involvement?.(a)}
                onInvolvementNotNow={() => void bridge.involvement?.('dismiss')}
                onDevopsOffer={(a) => void bridge.devopsOffer?.(a)}
                devopsTooLate={state.devopsTooLate}
              />
            ))}
          </ul>
        </>
      )}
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
      {state.serverCa && <ServerCaPanel view={state.serverCa} onAction={(a) => void bridge.serverCa?.(a)} />}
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
      <SavedCas saved={savedCas} onRemove={removeCa} />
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
    <div className="shell">
      <div className="brand">
        <img className="brand-light" src={logoLight} alt="" width={147} height={32} />
        <img className="brand-dark" src={logoDark} alt="" width={147} height={32} />
      </div>
      <UpdateBanner view={update} os={boot.os} current={boot.version ?? ''} bridge={bridge} />
      <SetupWindow state={boot.state} os={boot.os} defaultServer={boot.defaultServer} bridge={bridge} />
      {boot.version && <p className="about">{updateWords.about(boot.version)}</p>}
    </div>
  );
}
