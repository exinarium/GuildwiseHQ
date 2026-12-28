import type { HealthComputer } from '@aom/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { CopyButton } from '../delivery/connect/CopyButton.tsx';
import { cx } from '../ui/cx.ts';
import { TextInput } from '../ui.tsx';
import {
  APP_REMOVAL,
  INSTANCE_RE,
  personOk,
  RUNNER_DISTRO,
  type RunnerMode,
  runnerShapeOf,
  SYSTEM_NAME,
  TASK_COMMAND,
  UNINSTALL_WORDS as U,
  UNREGISTER_COMMAND,
  type UninstallSystem,
  uninstallCommand,
} from './uninstall-words.ts';

const SYSTEMS: UninstallSystem[] = ['linux', 'macos', 'windows'];
const MODES: RunnerMode[] = ['dedicated', 'person'];

/**
 * "Remove Guildwise from this computer" on a computer card: the uninstall command for its system, named runner or
 * own-user runner, with Copy, the notes around it and how to remove the Guildwise app. `cli` is the runner's own
 * command prefix (own online computers only); without it the page guesses from the platform and the person chooses.
 */
export function UninstallPanel({
  c,
  cli,
}: {
  c: Pick<HealthComputer, 'id' | 'name' | 'platform' | 'cloudKind'>;
  cli: string | null;
}) {
  const shape = runnerShapeOf(c.platform, cli);
  const [system, setSystem] = useState<UninstallSystem>(shape.system);
  const [mode, setMode] = useState<RunnerMode>(shape.mode);
  const [instance, setInstance] = useState(shape.instance ?? '');
  const [person, setPerson] = useState(shape.person ?? '');
  const id = c.id;
  const codespace = c.cloudKind === 'codespaces';
  const vps = c.cloudKind === 'vps';
  const nativeWindows = shape.nativeWindows && system === 'windows';
  const noCommand = codespace || nativeWindows;

  const inst = instance.trim();
  const who = person.trim();
  const instanceBad = mode === 'dedicated' && inst !== '' && !INSTANCE_RE.test(inst);
  const personBad = mode === 'person' && !personOk(who);
  const distro = system === 'windows' ? shape.distro : null;
  const args = {
    system,
    instance: mode === 'dedicated' && inst !== '' ? inst : null,
    person: mode === 'person' ? who : null,
    distro,
  };
  const command = noCommand || instanceBad || personBad ? null : uninstallCommand(args);
  const dryRun = command ? uninstallCommand({ ...args, dryRun: true }) : null;
  const retire = (before: string, after: string) => (
    <>
      {before} {c.name}{' '}
      <Link className="underline" to={`/settings/computers#computer-${c.id}`}>
        {after}
      </Link>
    </>
  );

  return (
    <details className="mt-3 text-sm" data-testid={`uninstall-${id}`}>
      <summary className="cursor-pointer">{U.summary}</summary>
      <div className="mt-2 flex flex-col gap-3">
        <p>{U.lead}</p>
        {codespace ? (
          <p data-testid={`uninstall-codespace-${id}`}>{retire(U.codespaces, U.onComputers)}</p>
        ) : (
          <>
            {!vps && (
              <Choice
                label={U.system}
                value={system}
                options={SYSTEMS.map((s) => ({ value: s, label: SYSTEM_NAME[s] }))}
                onChange={setSystem}
                testId={(s) => `uninstall-system-${id}-${s}`}
                note={shape.known ? U.known : undefined}
              />
            )}
            {nativeWindows ? (
              <p data-testid={`uninstall-native-${id}`}>{retire(U.nativeWindows, U.onComputers)}</p>
            ) : (
              <>
                <Choice
                  label={U.runsAs}
                  value={mode}
                  options={MODES.map((m) => ({
                    value: m,
                    label: m === 'dedicated' ? U.dedicated : U.person,
                  }))}
                  onChange={setMode}
                  testId={(m) => `uninstall-mode-${id}-${m}`}
                />
                {mode === 'dedicated' ? (
                  <TextInput
                    label={U.instanceLabel}
                    value={instance}
                    onChange={(e) => setInstance(e.target.value)}
                    error={instanceBad ? U.instanceRule : undefined}
                    autoComplete="off"
                    spellCheck={false}
                    data-testid={`uninstall-instance-${id}`}
                  />
                ) : (
                  <TextInput
                    label={U.personLabel}
                    value={person}
                    onChange={(e) => setPerson(e.target.value)}
                    // the rule is an alert only once something was typed; before that it is a hint
                    error={personBad && who !== '' ? U.personRule : undefined}
                    hint={`${who === '' ? `${U.personRule} ` : ''}${U.dataDir}`}
                    autoComplete="off"
                    spellCheck={false}
                    data-testid={`uninstall-person-${id}`}
                  />
                )}
                {command && dryRun && (
                  <>
                    <CommandBox
                      lead={
                        system === 'windows'
                          ? U.runWindows(c.name)
                          : vps
                            ? U.runVps(c.name)
                            : U.runHere(c.name)
                      }
                      text={command}
                      testId={`uninstall-command-${id}`}
                      copyId={`uninstall-copy-${id}`}
                    />
                    <CommandBox
                      lead={U.dryRun}
                      text={dryRun}
                      testId={`uninstall-dry-run-${id}`}
                      copyId={`uninstall-dry-run-copy-${id}`}
                    />
                  </>
                )}
                <ul className="list-disc pl-5 text-subtle" data-testid={`uninstall-notes-${id}`}>
                  <li>{system === 'windows' ? U.passwordWindows : U.passwordUnix}</li>
                  <li>{U.listsFirst}</li>
                  <li>{U.localWork}</li>
                  <li>
                    {U.stays}
                    {mode === 'person' && ` ${U.staysPerson}`}
                  </li>
                  <li>{retire(U.retireBefore, U.retireAfter)}</li>
                  <li>{U.again}</li>
                </ul>
                {system === 'windows' && (
                  <div data-testid={`uninstall-windows-${id}`}>
                    <p className="font-medium">{U.windowsAfter}</p>
                    {/* a named runner shares Guildwise's own Linux and its task with the other runners of the PC */}
                    {mode === 'dedicated' && inst !== '' ? (
                      <p className="mt-1 text-subtle" data-testid={`uninstall-shared-${id}`}>
                        {U.sharedWindows}
                      </p>
                    ) : (
                      <ol className="mt-1 flex list-decimal flex-col gap-2 pl-5">
                        {mode === 'person' || (distro && distro !== RUNNER_DISTRO) ? (
                          <li>{U.ownDistro(distro && distro !== RUNNER_DISTRO ? distro : 'Linux')}</li>
                        ) : (
                          <li>
                            <CommandBox
                              lead={U.unregister}
                              text={UNREGISTER_COMMAND}
                              testId={`uninstall-unregister-${id}`}
                              copyId={`uninstall-unregister-copy-${id}`}
                            />
                            <p className="text-subtle">{U.unregisterWarn}</p>
                          </li>
                        )}
                        <li>
                          <CommandBox
                            lead={U.task}
                            text={TASK_COMMAND}
                            testId={`uninstall-task-${id}`}
                            copyId={`uninstall-task-copy-${id}`}
                          />
                          <p className="text-subtle">{U.taskOr}</p>
                        </li>
                        <li>{U.wslconfig}</li>
                      </ol>
                    )}
                  </div>
                )}
              </>
            )}
            {!vps && (
              <div data-testid={`uninstall-app-${id}`}>
                <p className="font-medium">{U.appTitle}</p>
                <ol className="mt-1 list-decimal pl-5">
                  {APP_REMOVAL[system].map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
                <p className="mt-1 text-subtle">{U.appFirst}</p>
              </div>
            )}
          </>
        )}
        <Link className="underline" to="/help/workstations-and-installer#uninstalling">
          {U.readMore}
        </Link>
      </div>
    </details>
  );
}

/** A row of pressed/unpressed buttons (the Segmented look), each with its own test id. */
function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  testId,
  note,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
  testId: (v: T) => string;
  note?: string | undefined;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-medium">{label}</span>
      <div
        role="group"
        aria-label={label}
        className="inline-flex rounded-control border border-control bg-sunken p-0.5"
      >
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            aria-pressed={value === o.value}
            onClick={() => onChange(o.value)}
            data-testid={testId(o.value)}
            className={cx(
              'h-7 rounded-[6px] px-3 text-sm font-medium [@media(pointer:coarse)]:h-9',
              value === o.value ? 'bg-surface text-fg shadow-sm' : 'text-muted hover:text-fg',
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
      {note && <span className="text-xs text-subtle">{note}</span>}
    </div>
  );
}

/** A command in a wrapping mono box with its Copy button (the LocalCommand look). */
function CommandBox({
  lead,
  text,
  testId,
  copyId,
}: {
  lead: string;
  text: string;
  testId: string;
  copyId: string;
}) {
  return (
    <div className="flex flex-col gap-1">
      <p>{lead}</p>
      <div className="flex flex-wrap items-start gap-2">
        <code
          className="min-w-0 flex-1 rounded-md border border-line bg-sunken px-3 py-2 font-mono text-xs break-all text-fg"
          data-testid={testId}
        >
          {text}
        </code>
        <CopyButton text={text} label={U.copy} testId={copyId} />
      </div>
    </div>
  );
}
