import {
  BuildArgNameSchema,
  BuildSecretIdSchema,
  BuildTargetSchema,
  CheckoutSubdirSchema,
  DEFAULT_RELEASE_DEST,
  reservedBuildArgReason,
} from '@aom/shared';
import { Button, Disclosure, Select, TextInput } from '../ui.tsx';
import {
  type AlsoRebuildAnswers,
  type Answers,
  type BuildAnswers,
  type BuildArgAnswer,
  emptyBuild,
  guessExtraImage,
  imageVarOfService,
  releaseCopyUnavailable,
  type Stack,
  sshSeveralParts,
} from './answers.ts';

const SECRET_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const errorOf = (ok: boolean, message: string): string | undefined => (ok ? undefined : message);

/** The message of a name the deploy scripts rely on (the save refuses it too). */
export function reservedError(name: string): string | undefined {
  const why = name ? reservedBuildArgReason(name) : null;
  return why ? `${name} cannot be used: ${why}` : undefined;
}

/** Copy the signed runner release into the build context: on only for a place that takes only signed runners. */
export function RunnerReleaseCopy({
  answers,
  set,
  signedRunner,
}: {
  answers: Answers;
  set: (p: Partial<Answers>) => void;
  signedRunner: boolean;
}) {
  const why = releaseCopyUnavailable(answers, signedRunner);
  const rr = answers.runnerRelease ?? { on: false, dest: DEFAULT_RELEASE_DEST };
  const on = rr.on && !why;
  const destOk = CheckoutSubdirSchema.safeParse(rr.dest.trim()).success;
  return (
    <div className="flex flex-col gap-2">
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4"
          checked={on}
          disabled={!!why}
          onChange={(e) => set({ runnerRelease: { ...rr, on: e.target.checked } })}
          data-testid="runner-release-copy"
        />
        <span>Copy the signed Guildwise app release into the build context</span>
      </label>
      {why ? (
        <p className="text-sm text-fg-muted" data-testid="runner-release-unavailable">
          {why}
        </p>
      ) : (
        on && (
          <div className="ml-6">
            <TextInput
              label="Folder in the approved version"
              value={rr.dest}
              placeholder={DEFAULT_RELEASE_DEST}
              hint="The signed release checked for this place is copied here before the build. If none was prepared, the update stops before anything is built."
              autoCapitalize="none"
              spellCheck={false}
              error={errorOf(
                destOk,
                "a folder inside the approved version, like runner-release/ (no leading /, no '..')",
              )}
              onChange={(e) => set({ runnerRelease: { ...rr, dest: e.target.value.trim() } })}
              data-testid="runner-release-dest"
            />
          </div>
        )
      )}
    </div>
  );
}

/** The target and the build arguments of one service. */
function BuildEditor({
  value,
  onChange,
  testId,
}: {
  value: BuildAnswers;
  onChange: (b: BuildAnswers) => void;
  testId: string;
}) {
  const setArg = (i: number, p: Partial<BuildArgAnswer>) =>
    onChange({ ...value, args: value.args.map((a, j) => (j === i ? { ...a, ...p } : a)) });
  const isMount = (a: BuildArgAnswer) => a.kind === 'mount';
  /** A name used in another row: twice of the same kind, or both a build argument and a secret mount. */
  const duplicateError = (a: BuildArgAnswer, i: number): string | undefined => {
    if (!a.name) return undefined;
    const other = value.args.find((b, j) => j !== i && b.name === a.name);
    if (!other) return undefined;
    return isMount(other) === isMount(a)
      ? 'used twice'
      : 'both a build argument and a secret mount: give it one kind only';
  };
  const nameError = (a: BuildArgAnswer, i: number): string | undefined =>
    (isMount(a)
      ? errorOf(
          !a.name || BuildSecretIdSchema.safeParse(a.name).success,
          'letters, digits and . _ - only, starting with a letter or digit',
        )
      : errorOf(!a.name || BuildArgNameSchema.safeParse(a.name).success, 'letters, digits and _ only')) ??
    reservedError(a.name) ??
    duplicateError(a, i);
  const fromSecret = (a: BuildArgAnswer) => a.kind === 'secret' || a.kind === 'mount';
  return (
    <div className="flex flex-col gap-2" data-testid={testId}>
      <TextInput
        label="Build target (optional)"
        value={value.target}
        placeholder="runtime"
        hint="The stage of the Dockerfile to build. Empty: the one your compose file names."
        autoCapitalize="none"
        spellCheck={false}
        error={errorOf(
          !value.target.trim() || BuildTargetSchema.safeParse(value.target.trim()).success,
          'letters, digits and . _ - only',
        )}
        onChange={(e) => onChange({ ...value, target: e.target.value })}
        data-testid={`${testId}-target`}
      />
      <span className="text-sm font-medium text-fg">Build arguments</span>
      {value.args.map((a, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own while they are typed
        <div key={i} className="flex flex-col gap-1" data-testid={`${testId}-arg`}>
          <div className="flex flex-wrap items-end gap-2">
            <TextInput
              label="Name"
              value={a.name}
              placeholder={isMount(a) ? 'NPM_TOKEN' : 'RUNNER_RELEASE'}
              autoCapitalize="none"
              spellCheck={false}
              error={nameError(a, i)}
              onChange={(e) => setArg(i, { name: e.target.value.trim() })}
              data-testid={`${testId}-arg-name`}
            />
            <Select
              label="Kind"
              value={a.kind}
              onChange={(e) => setArg(i, { kind: e.target.value as BuildArgAnswer['kind'], value: '' })}
              data-testid={`${testId}-arg-kind`}
            >
              <option value="text">Text</option>
              <option value="secret">Secret, build argument (visible in image history)</option>
              <option value="mount">Secret mount (not stored in the image)</option>
            </Select>
            <TextInput
              label={fromSecret(a) ? 'Secret name' : 'Value'}
              value={a.value}
              placeholder={fromSecret(a) ? 'UAT_RUNNER_PUBKEY' : 'own-key'}
              autoCapitalize="none"
              spellCheck={false}
              error={
                fromSecret(a)
                  ? (errorOf(!a.value || SECRET_RE.test(a.value), 'UPPER_SNAKE_CASE') ??
                    reservedError(a.value))
                  : errorOf(!/[\r\n]/.test(a.value), 'one line')
              }
              onChange={(e) => setArg(i, { value: fromSecret(a) ? e.target.value.trim() : e.target.value })}
              data-testid={`${testId}-arg-value`}
            />
            <Button
              size="sm"
              onClick={() => onChange({ ...value, args: value.args.filter((_, j) => j !== i) })}
              data-testid={`${testId}-arg-remove`}
            >
              Remove
            </Button>
          </div>
          {a.kind === 'secret' && (
            <p className="text-sm text-fg-muted" data-testid={`${testId}-arg-secret-warning`}>
              Docker keeps build argument values in the image history and the BuildKit build history. For a
              value that must stay secret from anyone who can read the image, choose Secret mount.
            </p>
          )}
        </div>
      ))}
      {value.args.some(fromSecret) && (
        <p className="text-sm text-fg-muted">
          A secret is stored only by its name. Set its value under Secrets after saving: the computer that
          deploys fills it in, and it shows as **** in the preview, the dry run and the deploy log.
        </p>
      )}
      {value.args.some(isMount) && (
        <p className="text-sm text-fg-muted" data-testid={`${testId}-mount-hint`}>
          Use a secret mount in your Dockerfile as <code>RUN --mount=type=secret,id=&lt;name&gt; …</code>; the
          value is at /run/secrets/&lt;name&gt; during that step only. It needs BuildKit (the default on
          current Docker).
        </p>
      )}
      <div>
        <Button
          size="sm"
          onClick={() => onChange({ ...value, args: [...value.args, { name: '', kind: 'text', value: '' }] })}
          data-testid={`${testId}-arg-add`}
        >
          Add a build argument or secret
        </Button>
      </div>
    </div>
  );
}

/** The same rule as the save: two parts may not name their version in the same `.env` line. */
export function lineClash(answers: Answers, name: string): string | undefined {
  const own = (answers.alsoRebuild ?? []).find((x) => x.service === name)?.imageVar?.trim();
  if (!own) return undefined;
  const before = [
    ...(answers.imageVar ? [{ service: answers.appService, v: answers.imageVar }] : []),
    ...(answers.alsoRebuild ?? []).map((x) => ({ service: x.service, v: x.imageVar?.trim() ?? '' })),
  ];
  const first = before.find((x) => x.v === own);
  return first && first.service !== name
    ? `"${name}" uses the settings line ${own}, which "${first.service}" already uses`
    : undefined;
}

/**
 * Build settings of a Docker app: the app's build target and arguments, and the other parts of the compose file that are
 * rebuilt from the approved version with it. Nothing set: the app is built as before.
 */
export function BuildSettings({
  answers,
  set,
  stack,
  signedRunner = false,
  imageVars = [],
}: {
  answers: Answers;
  set: (p: Partial<Answers>) => void;
  stack: Stack | undefined;
  /** The environment's place takes only signed runners. */
  signedRunner?: boolean;
  /** The `.env` keys a part's version can be named in (on a server). */
  imageVars?: string[];
}) {
  const server = answers.hosting === 'ssh';
  const appBuild = answers.appBuild ?? emptyBuild();
  const extra = answers.alsoRebuild ?? [];
  const others = (stack?.services ?? [])
    .map((s) => s.name)
    .filter((n) => n !== answers.appService && n !== answers.dbService);
  for (const x of extra) if (!others.includes(x.service)) others.push(x.service);
  const setExtra = (list: AlsoRebuildAnswers[]) => set({ alsoRebuild: list });
  const open = !!answers.appBuild || extra.length > 0 || !!answers.runnerRelease?.on;
  return (
    <Disclosure summary="Build settings" defaultOpen={open} data-testid="build-settings">
      <div className="flex flex-col gap-4 pt-2">
        <RunnerReleaseCopy answers={answers} set={set} signedRunner={signedRunner} />
        <BuildEditor value={appBuild} onChange={(b) => set({ appBuild: b })} testId="build-app" />
        {others.length > 0 && (
          <div className="flex flex-col gap-2" data-testid="also-rebuild">
            <span className="text-sm font-medium text-fg">Also rebuild from the approved version</span>
            {sshSeveralParts(answers) && (
              <p className="text-sm text-fg-muted" data-testid="also-rebuild-server-hint">
                On a server, all parts switch together: a part with a settings line changes only that line of
                .env; the others are named in docker-compose.guildwise.yml next to your compose file.
              </p>
            )}
            {others.map((name) => {
              const picked = extra.find((x) => x.service === name);
              return (
                <div key={name} className="flex flex-col gap-2">
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="size-4"
                      checked={!!picked}
                      onChange={(e) =>
                        setExtra(
                          e.target.checked
                            ? [
                                ...extra,
                                {
                                  service: name,
                                  imageName: guessExtraImage(answers.imageName, name),
                                  build: emptyBuild(),
                                  ...(server ? { imageVar: imageVarOfService(stack, name, imageVars) } : {}),
                                },
                              ]
                            : extra.filter((x) => x.service !== name),
                        )
                      }
                      data-testid={`also-rebuild-${name}`}
                    />
                    <span>{name}</span>
                  </label>
                  {picked && (
                    <div className="ml-6 flex flex-col gap-2">
                      <TextInput
                        label="Image name"
                        value={picked.imageName}
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(e) =>
                          setExtra(
                            extra.map((x) =>
                              x.service === name ? { ...x, imageName: e.target.value.trim() } : x,
                            ),
                          )
                        }
                        data-testid={`also-rebuild-${name}-image`}
                      />
                      {server && answers.method === 'registry' && (
                        <p className="text-sm text-fg-muted" data-testid={`also-rebuild-ref-${name}`}>
                          {`Uploaded and downloaded as ${answers.registry || '<registry>'}/${picked.imageName}:<version>`}
                        </p>
                      )}
                      {server && (
                        <Select
                          label={`How is the version of ${name} named on the server?`}
                          value={picked.imageVar ?? ''}
                          onChange={(e) =>
                            setExtra(
                              extra.map((x) => (x.service === name ? { ...x, imageVar: e.target.value } : x)),
                            )
                          }
                          error={lineClash(answers, name)}
                          data-testid={`also-rebuild-${name}-imagevar`}
                        >
                          <option value="">In docker-compose.guildwise.yml next to the compose file</option>
                          {[...new Set([picked.imageVar ?? '', ...imageVars].filter(Boolean))].map((k) => (
                            <option key={k} value={k}>
                              The setting {k} in the .env file
                            </option>
                          ))}
                        </Select>
                      )}
                      <BuildEditor
                        value={picked.build}
                        onChange={(b) =>
                          setExtra(extra.map((x) => (x.service === name ? { ...x, build: b } : x)))
                        }
                        testId={`build-${name}`}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Disclosure>
  );
}
