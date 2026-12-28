import {
  type BuildCommandLineDto,
  blockersFor,
  type ComputerWaitDto,
  type OwnScriptPreview,
  type planChanges,
  type SetupPreviewDto,
} from '@aom/shared';
import { ComputerWaitNotice } from '../ComputerWaitNotice.tsx';
import { FoundChanges } from '../delivery/setup/FoundChanges.tsx';
import { Button, Callout, ErrorBox, Spinner } from '../ui.tsx';
import { type Answers, plainLint, restartWords, whenText } from './answers.ts';

/** The last step of the Add environment dialog: the steps as plain words, what is kept, then Save. */
export function EnvReview({
  answers,
  preview,
  previewing,
  previewError,
  changes,
  publishError,
  saving,
  written,
  failed,
  wait = null,
  onSave,
  onAgain,
  onDone,
  onAdvanced,
  removeFiles,
  onToggleRemove,
}: {
  answers: Answers;
  preview: SetupPreviewDto | undefined;
  previewing: boolean;
  previewError: unknown;
  changes: ReturnType<typeof planChanges>;
  publishError: unknown;
  saving: boolean;
  written: boolean;
  failed: string | null;
  /** What the computer does with the save, when there is something to say (never `sending` / `writing`). */
  wait?: ComputerWaitDto | null;
  onSave: () => void;
  onAgain: () => void;
  onDone: () => void;
  onAdvanced: () => void;
  removeFiles: string[];
  onToggleRemove: (path: string) => void;
}) {
  const errors = preview?.lint.filter((l) => l.level === 'error') ?? [];
  const warnings = preview?.lint.filter((l) => l.level === 'warn') ?? [];
  // Only this environment's own blockers stop its save; other environments' are shown below as information, never hidden.
  const allChanges = (preview?.changes?.length ? preview.changes : changes) as ReadonlyArray<{
    group: 'setup_once';
    env: string;
    text: string;
  }>;
  const blocked = blockersFor(allChanges, answers.name).length > 0;
  const otherBlockers = blockersFor(allChanges).filter((c) => c.env !== answers.name);
  const held = wait?.state === 'held';
  const saveOffReason = saving
    ? null
    : held
      ? `Save is off while ${wait?.computer?.name ?? 'the computer'} waits for an approval.`
      : previewing
        ? 'Save is off while the steps are being prepared.'
        : !preview
          ? 'Save is off until the steps are prepared. Choose Preview again.'
          : !preview.ok
            ? 'Save is off: these steps cannot be saved yet (see above).'
            : errors.some((l) => l.code === 'runner_update_needed')
              ? 'Save is off: Guildwise on the computer that writes the files must be updated first. Saving and releases both need it (see "Fix this first" above).'
              : errors.length > 0
                ? 'Save is off: fix the problems under "Fix this first" above.'
                : blocked
                  ? 'Save is off: this environment still needs something set up first (see "Needs setting up first" above).'
                  : null;
  const native = answers.runtime === 'native';
  return (
    <section className="flex flex-col gap-4" data-testid="env-review">
      <h3 className="text-lg font-semibold text-fg">Review: {answers.label}</h3>
      {previewing && (
        <div className="flex items-center gap-2 text-sm text-muted" role="status">
          <Spinner inline label="Preparing" />
          Preparing the steps...
        </div>
      )}
      <ErrorBox error={previewError} />
      {preview && !preview.ok && (
        <Callout tone="danger" title="These steps cannot be saved yet" data-testid="review-issues">
          <ul className="list-disc pl-4">
            {preview.issues.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
        </Callout>
      )}
      {preview?.ok && (
        <>
          <p className="text-sm text-muted">
            {native
              ? `Each update gets the new version, builds it in a new folder, switches to it and will ${restartWords(answers.native)}. The last ${answers.native.keepReleases} versions are kept.`
              : answers.hosting === 'ssh'
                ? `Each update backs up the database, ${answers.method === 'registry' ? `downloads the new version on ${answers.host}` : answers.method === 'build_on_server' ? `builds the new version on ${answers.host}` : `copies a new version to ${answers.host}`}, switches only the app, checks the site and goes back if it is not healthy.`
                : 'Each update backs up the database, rebuilds only the app from the approved version, checks it and goes back if it is not healthy.'}{' '}
            {whenText(answers.trigger)}.
          </p>
          {!answers.healthUrl.trim() && (
            <Callout tone="warning" title="Automatic rollback is off" data-testid="review-no-health">
              No address is checked after an update, so Guildwise cannot tell whether the{' '}
              {answers.hosting === 'ssh' || answers.role === 'live' ? 'live ' : ''}site still works and will
              not go back to the previous version by itself. Go back to the details to add an address, or save
              knowing this.
            </Callout>
          )}
          <FoundChanges items={preview.changes.filter((c) => c.env === answers.name)} />
          {(preview.buildCommands?.[answers.name]?.length ?? 0) > 0 && (
            <div className="rounded-control border border-line p-3 text-sm" data-testid="build-commands">
              <p className="font-medium text-fg">Build command</p>
              <p className="text-fg-muted">
                What each update runs. Values from secrets show as ****: they are filled in on the computer
                that deploys.
              </p>
              <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs">
                {preview.buildCommands?.[answers.name]?.map((c) => c.text).join('\n')}
              </pre>
            </div>
          )}
          <SecretMountsBlock lines={preview.buildCommands?.[answers.name] ?? []} />
          {preview.ownScripts?.[answers.name] && (
            <OwnScriptPreviewBlock preview={preview.ownScripts[answers.name] as OwnScriptPreview} />
          )}
          {otherBlockers.length > 0 && (
            <Callout
              tone="info"
              title="Another environment needs setting up first"
              data-testid="review-other-blockers"
            >
              <p className="mb-1">
                This does not stop you from saving {answers.label || answers.name}. It stops the publish of
                that environment until it is done.
              </p>
              <FoundChanges items={otherBlockers} showEnv />
            </Callout>
          )}
          {(preview.unmodelled?.length ?? 0) > 0 && (
            <div className="rounded-control border border-line p-3 text-sm" data-testid="review-unmodelled">
              <p className="font-medium text-fg">Other files in the project's deploy folder</p>
              <p className="mt-0.5 text-muted">
                Guildwise does not make these. They stay exactly as they are, unless you tick one to delete
                it.
              </p>
              <ul className="mt-2 flex flex-col gap-1">
                {preview.unmodelled?.map((f) => (
                  <li key={f}>
                    <label className="flex min-h-11 items-center gap-2">
                      <input
                        type="checkbox"
                        className="size-4"
                        checked={removeFiles.includes(f)}
                        onChange={() => onToggleRemove(f)}
                      />
                      <span className="font-mono text-xs [overflow-wrap:anywhere]">{f}</span>
                      <span className="text-xs text-subtle">
                        {removeFiles.includes(f) ? 'will be deleted' : 'kept'}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {errors.length > 0 && (
            <Callout tone="danger" title="Fix this first" data-testid="review-lint-errors">
              <ul className="list-disc pl-4">
                {errors.map((l) => (
                  <li key={l.message}>{plainLint(l)}</li>
                ))}
              </ul>
            </Callout>
          )}
          {warnings.length > 0 && (
            <Callout tone="warning" title="Good to know">
              <ul className="list-disc pl-4">
                {warnings.map((l) => (
                  <li key={l.message}>{plainLint(l)}</li>
                ))}
              </ul>
            </Callout>
          )}
        </>
      )}
      {written ? (
        <Callout tone="success" title="Saved" data-testid="review-saved">
          The steps are in the project's files. Next: <strong>Try it without changing anything</strong>, then
          the Owner approves this version. Nothing runs before that.
        </Callout>
      ) : (
        <>
          {wait && (
            <ComputerWaitNotice
              wait={wait}
              closable
              testId="env-save-wait"
              onSaveAgain={held ? undefined : onSave}
              saveAgainBusy={saving}
            />
          )}
          {failed && (
            <Callout tone="danger" title="The computer could not save it" data-testid="review-failed">
              {failed}
            </Callout>
          )}
          <ErrorBox error={publishError} />
        </>
      )}
      <div className="sticky bottom-0 -mx-5 flex flex-wrap gap-2 border-t border-line bg-surface px-5 py-3">
        {written ? (
          <Button variant="primary" onClick={onDone} data-testid="review-done">
            Done
          </Button>
        ) : (
          <>
            <Button
              variant="primary"
              onClick={onSave}
              loading={saving}
              disabled={!preview?.ok || errors.length > 0 || blocked || saving || held}
              data-testid="review-save"
            >
              Save
            </Button>
            <Button onClick={onAgain}>Preview again</Button>
            <Button variant="ghost" onClick={onAdvanced}>
              Show technical details
            </Button>
            {saveOffReason && (
              <p
                className="basis-full text-sm text-warning-soft-fg"
                role="status"
                data-testid="review-save-reason"
              >
                {saveOffReason}
              </p>
            )}
          </>
        )}
      </div>
      {!written && (
        <p className="text-xs text-subtle">
          Saving writes the steps into the project files. The Owner still approves the exact version before
          anything runs.
        </p>
      )}
    </section>
  );
}

/** "Your own script": what each update runs, with the variable names (secrets as NAME=****; values never reach here). */
/** The Dockerfile line of each secret mount, and what the build needs for it (nothing when there are none). */
export function SecretMountsBlock({ lines }: { lines: BuildCommandLineDto[] }) {
  const mounts = lines.flatMap((l) => (l.mounts ?? []).map((m) => ({ ...m, service: l.service })));
  if (!mounts.length) return null;
  return (
    <div className="rounded-control border border-line p-3 text-sm" data-testid="build-secret-mounts">
      <p className="font-medium text-fg">Your Dockerfile</p>
      <p className="text-fg-muted">
        Each secret mount reaches the build only as a BuildKit secret: its value is not stored in the image or
        its history. Add this line where the value is needed (your Dockerfile is not changed for you):
      </p>
      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs">
        {mounts.map((m) => `# ${m.service}, from secret ${m.secret}\n${m.dockerfileLine}`).join('\n')}
      </pre>
      <p className="mt-1 text-fg-muted" data-testid="build-secret-mounts-buildkit">
        This needs BuildKit, which current Docker uses by default (docker buildx; older Docker needs
        DOCKER_BUILDKIT=1), and Docker Compose with build secrets. Without them the update stops before
        anything is changed. Start the Dockerfile with # syntax=docker/dockerfile:1 if your Docker is older
        than 23.
      </p>
    </div>
  );
}

export function OwnScriptPreviewBlock({ preview }: { preview: OwnScriptPreview }) {
  return (
    <div className="rounded-control border border-line p-3 text-sm" data-testid="own-script-preview">
      <p className="font-medium text-fg">Your own script</p>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-fg-muted">Vault file</dt>
        <dd className="break-all font-mono">{preview.path}</dd>
        <dt className="text-fg-muted">sha256</dt>
        <dd className="break-all font-mono">{preview.sha256}</dd>
        <dt className="text-fg-muted">Command</dt>
        <dd className="break-all font-mono">{preview.command}</dd>
        <dt className="text-fg-muted">Runs in</dt>
        <dd>{preview.cwd}</dd>
        <dt className="text-fg-muted">Put back on failure</dt>
        <dd className="font-mono">{preview.rollbackServices.join(', ')}</dd>
      </dl>
      <p className="mt-2 text-fg-muted">Environment variables (values from secrets show as ****):</p>
      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs">
        {preview.env.join('\n')}
      </pre>
      <p className="mt-1 text-fg-muted">A try never runs your script: it only checks everything around it.</p>
    </div>
  );
}
