import { BuildArgNameSchema, BuildTargetSchema } from '@aom/shared';
import { Button, Disclosure, Select, TextInput } from '../ui.tsx';
import {
  type AlsoRebuildAnswers,
  type Answers,
  type BuildAnswers,
  type BuildArgAnswer,
  emptyBuild,
  guessExtraImage,
  type Stack,
} from './answers.ts';

const SECRET_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const errorOf = (ok: boolean, message: string): string | undefined => (ok ? undefined : message);

/** The target and the build arguments of one service. */
function BuildEditor({
  value,
  onChange,
  allowSecret,
  testId,
}: {
  value: BuildAnswers;
  onChange: (b: BuildAnswers) => void;
  allowSecret: boolean;
  testId: string;
}) {
  const setArg = (i: number, p: Partial<BuildArgAnswer>) =>
    onChange({ ...value, args: value.args.map((a, j) => (j === i ? { ...a, ...p } : a)) });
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
        <div key={i} className="flex flex-wrap items-end gap-2" data-testid={`${testId}-arg`}>
          <TextInput
            label="Name"
            value={a.name}
            placeholder="RUNNER_RELEASE"
            autoCapitalize="none"
            spellCheck={false}
            error={errorOf(
              !a.name || BuildArgNameSchema.safeParse(a.name).success,
              'letters, digits and _ only',
            )}
            onChange={(e) => setArg(i, { name: e.target.value.trim() })}
            data-testid={`${testId}-arg-name`}
          />
          {allowSecret && (
            <Select
              label="Kind"
              value={a.kind}
              onChange={(e) => setArg(i, { kind: e.target.value as BuildArgAnswer['kind'], value: '' })}
              data-testid={`${testId}-arg-kind`}
            >
              <option value="text">Text</option>
              <option value="secret">Secret</option>
            </Select>
          )}
          <TextInput
            label={a.kind === 'secret' ? 'Secret name' : 'Value'}
            value={a.value}
            placeholder={a.kind === 'secret' ? 'UAT_RUNNER_PUBKEY' : 'own-key'}
            autoCapitalize="none"
            spellCheck={false}
            error={
              a.kind === 'secret'
                ? errorOf(!a.value || SECRET_RE.test(a.value), 'UPPER_SNAKE_CASE')
                : errorOf(!/[\r\n]/.test(a.value), 'one line')
            }
            onChange={(e) =>
              setArg(i, { value: a.kind === 'secret' ? e.target.value.trim() : e.target.value })
            }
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
      ))}
      {value.args.some((a) => a.kind === 'secret') && (
        <p className="text-sm text-fg-muted">
          A secret is stored only by its name. Set its value under Secrets after saving: the computer that
          deploys fills it in, and it shows as **** in the preview, the dry run and the deploy log.
        </p>
      )}
      <div>
        <Button
          size="sm"
          onClick={() => onChange({ ...value, args: [...value.args, { name: '', kind: 'text', value: '' }] })}
          data-testid={`${testId}-arg-add`}
        >
          Add a build argument
        </Button>
      </div>
    </div>
  );
}

/**
 * Build settings of a Docker app: the app's build target and arguments, and the other parts of the compose file that are
 * rebuilt from the approved version with it. Nothing set: the app is built as before.
 */
export function BuildSettings({
  answers,
  set,
  stack,
}: {
  answers: Answers;
  set: (p: Partial<Answers>) => void;
  stack: Stack | undefined;
}) {
  const server = answers.hosting === 'ssh';
  const allowSecret = !(server && answers.method === 'build_on_server');
  const appBuild = answers.appBuild ?? emptyBuild();
  const extra = answers.alsoRebuild ?? [];
  const others = (stack?.services ?? [])
    .map((s) => s.name)
    .filter((n) => n !== answers.appService && n !== answers.dbService);
  for (const x of extra) if (!others.includes(x.service)) others.push(x.service);
  const setExtra = (list: AlsoRebuildAnswers[]) => set({ alsoRebuild: list });
  const open = !!answers.appBuild || extra.length > 0;
  return (
    <Disclosure summary="Build settings" defaultOpen={open} data-testid="build-settings">
      <div className="flex flex-col gap-4 pt-2">
        <BuildEditor
          value={appBuild}
          onChange={(b) => set({ appBuild: b })}
          allowSecret={allowSecret}
          testId="build-app"
        />
        {!server && others.length > 0 && (
          <div className="flex flex-col gap-2" data-testid="also-rebuild">
            <span className="text-sm font-medium text-fg">Also rebuild from the approved version</span>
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
                      <BuildEditor
                        value={picked.build}
                        onChange={(b) =>
                          setExtra(extra.map((x) => (x.service === name ? { ...x, build: b } : x)))
                        }
                        allowSecret={allowSecret}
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
