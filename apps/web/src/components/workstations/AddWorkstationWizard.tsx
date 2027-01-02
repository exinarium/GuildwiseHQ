import type { InstallerOs, InstallerSession, InstallerStatus, InstallerStep } from '@aom/shared';
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  Download,
  Hourglass,
  LifeBuoy,
  SkipForward,
} from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { isStepUpRefused } from '../../api/client.ts';
import { useCreateInstaller, useInstallerStatus } from '../../api/queries/workstations.ts';
import { ext } from '../../extension/index.ts';
import {
  detectOs,
  guideSteps,
  LINUX_FLAVOURS,
  type LinuxFlavour,
  OS_OPTIONS,
  whatItDoes,
} from '../../lib/installer-guide.ts';
import { installerView, nowLine, type StepRow, type StepRowState } from '../../lib/installer-progress.ts';
import { copyText } from '../../lib/secure.ts';
import { ComputerChecklist } from '../setup/ComputerChecklist.tsx';
import {
  Badge,
  Button,
  Callout,
  cx,
  Dialog,
  Disclosure,
  ErrorBox,
  Spinner,
  TextInput,
  useToast,
} from '../ui.tsx';
import { AddCodespaceForm, AddVpsForm } from './AddCloudWorkstation.tsx';
import { DesktopAppDownload } from './DesktopAppDownload.tsx';
import { DESKTOP_WORDS } from './desktop-app-words.ts';
import { InstallArt } from './InstallArt.tsx';
import { OfficeProgress, officeView } from './OfficeSetup.tsx';
import { SignedRunnersInstallNote } from './SignedRunners.tsx';

type Where = 'local' | 'server' | 'vps' | 'codespaces';
const WHERE: Array<{ value: Where; label: string; sub: string }> = [
  { value: 'local', label: 'My computer', sub: 'Windows, Mac or Linux, with the Guildwise app' },
  // the always-on server route: the one-line Linux command, run over SSH on a machine with no screen
  {
    value: 'server',
    label: 'A server that is always on',
    sub: 'Your team keeps working while your laptop is closed.',
  },
  { value: 'vps', label: 'A VPS (SSH)', sub: 'Any Linux server you can log in to' },
  { value: 'codespaces', label: 'GitHub Codespaces', sub: 'A cloud machine from GitHub' },
];

/**
 * "Add a workstation": pick the system, read
 * the plain-language steps, copy one command (or download the script) and watch the machine pair and report its
 * health checks. The command carries a short-lived link and a one-time pairing code; nothing long-lived.
 */
export function AddWorkstationWizard({
  open,
  onOpenChange,
  onPairWithCode,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The "I already have the runner" path: the one-time code dialog. */
  onPairWithCode: () => void;
}) {
  const [where, setWhere] = useState<Where>('local');
  const [os, setOs] = useState<InstallerOs>(() => detectOs(navigator));
  const [flavour, setFlavour] = useState<LinuxFlavour>('ubuntu');
  const [name, setName] = useState('');
  const create = useCreateInstaller();
  const [session, setSession] = useState<InstallerSession | null>(null);
  const status = useInstallerStatus(session?.id);

  // Changing the system, or reopening, starts a new session: a new one-time code and link.
  const made = useRef<string>('');
  // The person has asked for a command in this opening. Until then nothing is requested, so opening the window does
  // not ask the "Confirm it's you" question; a cancelled question sends them back to the button.
  const [wanted, setWanted] = useState(false);
  const request = () => {
    made.current = `${os}`;
    setSession(null);
    create.mutate(
      { os, ...(name.trim() ? { name: name.trim() } : {}) },
      {
        onSuccess: (s) => setSession(s),
        onError: (e) => {
          if (!isStepUpRefused(e)) return;
          made.current = '';
          setWanted(false);
        },
      },
    );
  };
  // The button: the first press sets `wanted` and the effect sends the one request; a retry after an error sends it.
  const getCommand = () => {
    if (create.isPending) return;
    if (wanted) request();
    else setWanted(true);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new session only when the system changes, the dialog opens or the person asks
  useEffect(() => {
    if (!open || (!wanted && !session) || (where !== 'local' && where !== 'server')) return;
    if (made.current === `${os}` && (session || create.isPending)) return;
    request();
  }, [open, os, where, wanted]);

  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      made.current = '';
      setWanted(false);
      setSession(null);
      create.reset();
    }
  };
  const refused = isStepUpRefused(create.error);

  const st = status.data;
  return (
    <Dialog
      open={open}
      onOpenChange={close}
      size="xl"
      title="Add a computer"
      description="Connect a computer of yours for your team to work on. This takes about ten minutes and you do not need to know anything about servers."
    >
      <div className="flex flex-col gap-5" data-testid="add-workstation">
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-semibold text-fg">Where should your team work?</legend>
          <div role="radiogroup" aria-label="Where your team works" className="grid gap-2 sm:grid-cols-3">
            {WHERE.map((o) => (
              <button
                key={o.value}
                type="button"
                role="radio"
                aria-checked={where === o.value}
                data-testid={`where-${o.value}`}
                onClick={() => {
                  setWhere(o.value);
                  if (o.value === 'server') setOs('linux');
                }}
                className={cx(
                  'rounded-card border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none',
                  where === o.value
                    ? 'border-brand bg-brand-soft text-brand-soft-fg'
                    : 'border-control bg-surface text-fg hover:bg-sunken',
                )}
              >
                <span className="block text-base font-semibold">{o.label}</span>
                <span className="block text-sm opacity-80">{o.sub}</span>
              </button>
            ))}
          </div>
        </fieldset>
        {where === 'vps' && <AddVpsForm onDone={() => close(false)} />}
        {where === 'codespaces' && <AddCodespaceForm onDone={() => close(false)} />}
        {(where === 'local' || where === 'server') && (
          <>
            <SignedRunnersInstallNote />
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-sm font-semibold text-fg">
                1. Which computer will your team work on?
              </legend>
              <div role="radiogroup" aria-label="Operating system" className="grid gap-2 sm:grid-cols-3">
                {OS_OPTIONS.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    role="radio"
                    aria-checked={os === o.value}
                    data-testid={`os-${o.value}`}
                    onClick={() => setOs(o.value)}
                    className={cx(
                      'rounded-card border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none',
                      os === o.value
                        ? 'border-brand bg-brand-soft text-brand-soft-fg'
                        : 'border-control bg-surface text-fg hover:bg-sunken',
                    )}
                  >
                    <span className="block text-base font-semibold">{o.label}</span>
                    <span className="block text-sm opacity-80">{o.sub}</span>
                  </button>
                ))}
              </div>
              {os === 'linux' && (
                <div className="mt-1 flex flex-wrap items-center gap-2 text-sm" data-testid="linux-flavours">
                  {LINUX_FLAVOURS.map((f) => (
                    <button
                      key={f.value}
                      type="button"
                      aria-pressed={flavour === f.value}
                      onClick={() => setFlavour(f.value)}
                      className={cx(
                        'rounded-full border px-3 py-1',
                        flavour === f.value
                          ? 'border-brand bg-brand-soft text-brand-soft-fg'
                          : 'border-control text-muted hover:bg-sunken',
                      )}
                    >
                      {f.label}
                    </button>
                  ))}
                  <span className="text-subtle">{LINUX_FLAVOURS.find((f) => f.value === flavour)?.note}</span>
                </div>
              )}
              {os === 'windows' && (
                <p className="text-sm text-muted">
                  On Windows your team works inside <strong>WSL2</strong>, Microsoft's built-in Linux, in a
                  private space of its own. Setup takes care of it for you.
                </p>
              )}
            </fieldset>

            <div className="max-w-sm">
              <TextInput
                label="Name for this computer (optional)"
                id="workstation-name"
                value={name}
                maxLength={80}
                placeholder="Defaults to the computer's name"
                onChange={(e) => setName(e.target.value)}
                onBlur={() => {
                  // a new name goes into a new script: ask for a fresh session
                  made.current = '';
                  if (session)
                    create.mutate(
                      { os, ...(name.trim() ? { name: name.trim() } : {}) },
                      { onSuccess: (s) => setSession(s) },
                    );
                }}
              />
            </div>

            <DesktopAppSection os={os} onOsChange={setOs} name={name} />

            <section aria-labelledby="install-steps" className="flex flex-col gap-3">
              <h3 id="install-steps" className="text-sm font-semibold text-fg">
                2. Install the Guildwise app on that computer
              </h3>
              <ol className="flex flex-col gap-2" data-testid="install-steps">
                {guideSteps(os).map((s, i) => (
                  <li
                    key={s.id}
                    className="flex items-start gap-3 rounded-card border border-line bg-surface p-3"
                  >
                    <InstallArt kind={s.art} />
                    <div className="min-w-0 flex-1">
                      <p className="text-base font-semibold text-fg">
                        <span className="mr-1.5 text-subtle">{i + 1}.</span>
                        {s.title}
                      </p>
                      <p className="mt-0.5 text-sm text-muted">{s.body}</p>
                      {s.command &&
                        (session ? (
                          <CommandBox session={session} />
                        ) : (
                          // Stays mounted while the request runs, so a cancelled "Confirm it's you" returns focus here.
                          <div className="mt-2 flex flex-col gap-2">
                            <div className="flex flex-wrap items-center gap-3">
                              <Button
                                variant="primary"
                                size="sm"
                                onClick={getCommand}
                                aria-busy={create.isPending}
                                data-testid="get-install-command"
                              >
                                Get the command
                              </Button>
                              {create.isPending && <Spinner inline label="Preparing your install command" />}
                            </div>
                            <p className="text-xs text-subtle">
                              The command is made only when you ask. You may be asked to confirm it's you.
                            </p>
                            <ErrorBox error={refused ? null : create.error} onRetry={getCommand} />
                          </div>
                        ))}
                    </div>
                  </li>
                ))}
              </ol>
              <Disclosure summary="What will this change on my computer?" data-testid="what-it-does">
                <ul className="list-disc space-y-1 pl-6 text-sm text-muted">
                  {whatItDoes(os).map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
                <p className="mt-2 text-sm text-muted">
                  You can read the whole script before you run it: use <strong>Download the script</strong>.
                  It contains a one-time pairing code and this server's address, and no password or long-lived
                  key.
                </p>
              </Disclosure>
            </section>

            {session && (
              <section aria-labelledby="install-progress" className="flex flex-col gap-3">
                <h3 id="install-progress" className="text-sm font-semibold text-fg">
                  3. Watch it connect
                </h3>
                <Progress session={session} status={st} onClose={() => close(false)} />
              </section>
            )}

            <p className="border-t border-line pt-3 text-sm text-muted">
              Already have the Guildwise app on this computer?{' '}
              <button
                type="button"
                data-testid="pair-with-code"
                className="font-medium text-brand-text underline-offset-2 hover:underline"
                onClick={() => {
                  close(false);
                  onPairWithCode();
                }}
              >
                Pair it with a code instead
              </button>
              .
            </p>
          </>
        )}
      </div>
    </Dialog>
  );
}

function CommandBox({ session }: { session: InstallerSession }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const ok = await copyText(session.oneLiner);
    setCopied(ok);
    if (ok) toast.success('Command copied');
  };
  return (
    <div className="mt-2 flex flex-col gap-2">
      <pre
        data-testid="install-command"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard reachable
        tabIndex={0}
        className="overflow-x-auto rounded-control bg-ink p-2.5 font-mono text-xs text-ink-strong"
      >
        {session.oneLiner}
      </pre>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" onClick={copy} data-testid="copy-install-command">
          {copied ? 'Copied' : 'Copy command'}
        </Button>
        <a
          href={session.downloadUrl}
          download={session.fileName}
          data-testid="download-script"
          className="inline-flex h-8 items-center gap-2 rounded-control border border-control bg-surface px-3 text-sm font-medium text-fg hover:bg-sunken [@media(pointer:coarse)]:min-h-11"
        >
          <Download aria-hidden="true" className="size-4" />
          Download the script
        </a>
        <span className="text-xs text-subtle">
          Works for 30 minutes
          {session.release ? ` · Guildwise app ${session.release.version}` : ''}
        </span>
      </div>
      {!session.release && (
        <Callout tone="warning" data-testid="no-release">
          This server has no download of the Guildwise app yet, so the install cannot finish. Ask your
          platform administrator to publish a release.
        </Callout>
      )}
    </div>
  );
}

const STAGES = ['started', 'paired', 'checks', 'done'] as const;

function Progress({
  session,
  status,
  onClose,
}: {
  session: InstallerSession;
  status: InstallerStatus | undefined;
  onClose: () => void;
}) {
  const state = status?.state ?? 'waiting';
  const failed = status?.result === 'failed';
  const succeeded = state === 'done' && !failed;
  const lastFail: InstallerStep | undefined = status?.steps.filter((s) => s.status === 'fail').at(-1);
  // office work only shows its own connected and failed states
  const office = ['setting-up', 'key', 'failed', 'connected'].includes(officeView(status).kind);
  const view = installerView(status);
  const started = state !== 'waiting' && state !== 'expired';
  const running = state === 'running' || state === 'paired' || state === 'checking';
  // Only "started" (before the command runs) and "checks" (once the check lines come in) ever spin: the step the
  // installer is at is shown below, from what it reported, never guessed from the overall state.
  const stage = {
    started: { done: started, current: state === 'waiting' },
    paired: {
      done: Boolean(status?.workstationId) || state === 'paired' || state === 'checking' || succeeded,
      current: false,
    },
    checks: { done: view.checks === 'done', current: view.checks === 'current' && !failed },
    done: { done: succeeded, current: false },
  };
  return (
    <div className="flex flex-col gap-3" data-testid="install-progress" data-state={state}>
      <ol className="flex flex-col gap-1.5" aria-label="Progress">
        {STAGES.map((id) => {
          const { done, current } = stage[id];
          const label = {
            started: started
              ? 'The Guildwise app is installing on your computer'
              : 'Waiting for you to run the command',
            paired: status?.workstationName
              ? `Paired as ${status.workstationName}`
              : 'Paired with your account',
            checks: 'Health checks',
            done: 'Ready',
          }[id];
          return (
            <li
              key={id}
              data-testid={`stage-${id}`}
              data-done={done || undefined}
              aria-current={current ? 'step' : undefined}
              className={cx(
                'flex items-center gap-2 text-sm',
                done ? 'text-fg' : current ? 'font-medium text-fg' : 'text-subtle',
              )}
            >
              {done ? (
                <CircleCheck aria-hidden="true" className="size-5 text-success" />
              ) : current ? (
                <Spinner inline label={label} />
              ) : (
                <CircleDashed aria-hidden="true" className="size-5" />
              )}
              <span>{label}</span>
            </li>
          );
        })}
      </ol>

      {running && view.current && <InstallNow row={view.current} />}
      {view.rows.length > 0 && <TerminalSteps rows={view.rows} current={view.current} />}

      {status?.checks && status.checks.length > 0 && <ComputerChecklist checks={status.checks} />}

      {status && status.doctor.length > 0 && !status.checks?.length && (
        <ul
          className="grid gap-1 rounded-card border border-line bg-surface p-3 text-sm sm:grid-cols-2"
          data-testid="doctor-checks"
        >
          {status.doctor.map((d) => (
            <li key={d.step} className="flex items-start gap-2" data-testid={`doctor-${d.step}`}>
              <Badge tone={d.status === 'ok' ? 'green' : d.status === 'warn' ? 'amber' : 'red'}>
                {d.status === 'ok' ? 'ok' : d.status === 'warn' ? 'warn' : 'fail'}
              </Badge>
              <span className="min-w-0">
                <span className="font-medium text-fg">{d.step}</span>
                <span className="block break-words text-muted">{d.detail}</span>
              </span>
            </li>
          ))}
        </ul>
      )}

      {status && status.steps.length > 0 && (
        <Disclosure summary="Install log" data-testid="install-log">
          <ul className="space-y-0.5 font-mono text-xs text-muted">
            {status.steps.map((s) => (
              <li key={`${s.at}-${s.step}-${s.status}`}>
                [{s.status}] {s.step}
                {s.detail ? `: ${s.detail}` : ''}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}

      <OfficeProgress status={status} onRetry={onClose} />
      {state === 'done' && !failed && !office && (
        <Callout tone="success" role="status" data-testid="install-success">
          <span className="flex flex-wrap items-center gap-3">
            <span>
              {status?.workstationName ?? 'Your computer'} is connected. Hire an agent onto it to start
              working.
            </span>
            <Button size="sm" onClick={onClose}>
              Done
            </Button>
          </span>
        </Callout>
      )}
      {(state === 'expired' || (failed && !office)) && (
        <InstallFailure expired={state === 'expired'} reason={lastFail?.detail} onClose={onClose} />
      )}
      {state === 'waiting' && (
        <p className="text-xs text-subtle" data-testid="install-waiting-hint">
          Nothing to do here until you run the command. This page checks every couple of seconds.
        </p>
      )}
      <span className="sr-only">{session.id}</span>
    </div>
  );
}

/** What the terminal is doing right now: waiting for the person, or working on a step. */
function InstallNow({ row }: { row: StepRow }) {
  const { headline, detail } = nowLine(row);
  return (
    <Callout
      tone={row.state === 'waiting' ? 'warning' : 'info'}
      role="status"
      data-testid="install-now"
      data-state={row.state}
      title={headline}
    >
      {detail && <p>{detail}</p>}
    </Callout>
  );
}

const ROW_ICON: Record<StepRowState, ReactNode> = {
  done: <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-success" />,
  busy: null,
  waiting: <Hourglass aria-hidden="true" className="size-4 shrink-0 text-warning" />,
  skipped: <SkipForward aria-hidden="true" className="size-4 shrink-0 text-warning" />,
  off: <CircleSlash aria-hidden="true" className="size-4 shrink-0 text-subtle" />,
  warn: <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />,
  failed: <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-danger" />,
};

const ROW_BADGE: Partial<Record<StepRowState, ReactNode>> = {
  skipped: <Badge tone="amber">Skipped</Badge>,
  off: <Badge tone="neutral">Off</Badge>,
  failed: <Badge tone="red">Failed</Badge>,
};

/** The steps the installer reported in this run, in its order, with the one it is at marked. */
function TerminalSteps({ rows, current }: { rows: StepRow[]; current: StepRow | null }) {
  return (
    <ol
      aria-label="Steps on your computer"
      data-testid="terminal-steps"
      className="flex flex-col gap-1 rounded-card border border-line bg-surface p-3 text-sm"
    >
      {rows.map((r) => {
        const isCurrent = r === current;
        const showDetail = r.detail && r.state !== 'done' && r.state !== 'busy';
        return (
          <li
            key={r.name}
            data-testid="terminal-step"
            data-step={r.name}
            data-state={r.state}
            aria-current={isCurrent ? 'step' : undefined}
            className={cx(
              'flex items-start gap-2',
              r.state === 'done' ? 'text-muted' : isCurrent ? 'font-medium text-fg' : 'text-fg',
            )}
          >
            <span className="mt-0.5 inline-flex">
              {r.state === 'busy' ? <Spinner inline label={r.name} /> : ROW_ICON[r.state]}
            </span>
            {r.state !== 'busy' && (
              <span className="min-w-0">
                <span className="inline-flex flex-wrap items-center gap-2">
                  {r.name}
                  {ROW_BADGE[r.state]}
                </span>
                {showDetail && <span className="block break-words font-normal text-muted">{r.detail}</span>}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** Shown when an install failed or the link ran out: what to do next, with Help and Contact us one click away. */
export function InstallFailure({
  expired,
  reason,
  onClose,
}: {
  expired?: boolean;
  reason?: string | undefined;
  onClose?: () => void;
}) {
  return (
    <Callout
      tone={expired ? 'warning' : 'danger'}
      role="alert"
      data-testid="install-failure"
      title={expired ? 'This command has expired' : 'The install did not finish'}
    >
      <p>
        {expired
          ? 'For safety the command only works for 30 minutes. Choose your system again (or reopen this window) to get a new one.'
          : `Nothing is broken: run the same command again and it carries on where it stopped.${reason ? ` What it said: ${reason}` : ''}`}
      </p>
      <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        <Link
          to="/help/install-troubleshooting"
          onClick={onClose}
          className="inline-flex items-center gap-1 font-medium underline"
          data-testid="install-help"
        >
          <LifeBuoy aria-hidden="true" className="size-4" />
          Read the install help
        </Link>
        {ext.helpTabs?.some((t) => t.id === 'contact') && (
          <Link
            to="/help/contact?from=installer"
            onClick={onClose}
            className="inline-flex items-center gap-1 font-medium underline"
            data-testid="install-contact"
          >
            <CircleAlert aria-hidden="true" className="size-4" />
            Contact us
          </Link>
        )}
      </p>
    </Callout>
  );
}

/** The desktop app download, when this server offers it; the terminal installer below stays as it is. */
function DesktopAppSection(props: { os: InstallerOs; onOsChange: (os: InstallerOs) => void; name: string }) {
  return (
    <section aria-label={DESKTOP_WORDS.section} className="flex flex-col gap-2">
      <DesktopAppDownload {...props} />
    </section>
  );
}
