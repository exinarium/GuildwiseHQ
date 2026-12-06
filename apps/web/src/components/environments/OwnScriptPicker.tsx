import { OwnScriptArgSchema, type VaultScriptInfo } from '@aom/shared';
import { useVaultScripts } from '../../api/queries/deploy-setup.ts';
import { Button, Callout, Disclosure, Spinner, TextInput } from '../ui.tsx';
import type { OwnScriptAnswers, Stack } from './answers.ts';

/** Why a vault file cannot be picked as the deploy script (null: it can). */
export function unpickableReason(f: Pick<VaultScriptInfo, 'shebang' | 'secret'>): string | null {
  if (f.secret) return `It seems to hold ${f.secret}: keep secrets under Secrets, not in the script.`;
  if (!f.shebang) return 'It does not start with a #! line (for example #!/usr/bin/env bash).';
  return null;
}

/** The arguments as typed, and the first one the shared charset refuses (null: all fine). */
export function badArg(args: string): string | null {
  for (const a of args.split(/\s+/).filter(Boolean)) if (!OwnScriptArgSchema.safeParse(a).success) return a;
  return null;
}

/**
 * "Use my own deploy script": lists the script files of the project vault (read by the computer that holds the vault),
 * shows the chosen one read-only with its full sha256, its fixed arguments and the services it updates.
 */
export function OwnScriptPicker({
  projectId,
  value,
  onChange,
  appService,
  stack,
}: {
  projectId: string;
  value: OwnScriptAnswers | undefined;
  onChange: (v: OwnScriptAnswers) => void;
  appService: string;
  stack: Stack | undefined;
}) {
  const list = useVaultScripts(projectId);
  const file = useVaultScripts(value?.path ? projectId : undefined, value?.path);
  const files = list.result?.ok ? list.result.files : [];
  const current = value?.path ? files.find((f) => f.path === value.path) : undefined;
  const changed = !!current && !!value && current.sha256 !== value.sha256;
  const services = (stack?.services ?? []).map((s) => s.name).filter((n) => n !== appService);
  const arg = badArg(value?.args ?? '');
  const pick = (f: VaultScriptInfo) =>
    onChange({ path: f.path, sha256: f.sha256, args: value?.args ?? '', services: value?.services ?? [] });
  return (
    <div className="flex flex-col gap-3" data-testid="own-script-picker">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium text-fg">Scripts in the project vault</p>
        <Button size="sm" variant="secondary" onClick={() => list.refresh()} data-testid="own-script-refresh">
          Check again
        </Button>
      </div>
      {list.loading && <Spinner inline label="Reading the project vault" />}
      {list.error && (
        <Callout tone="danger" data-testid="own-script-error">
          {list.error instanceof Error ? list.error.message : 'The project vault could not be read.'}
        </Callout>
      )}
      {list.result && !list.result.ok && <Callout tone="danger">{list.result.error}</Callout>}
      {(list.status === 'failed' || list.status === 'expired') && (
        <Callout tone="warning">
          The computer that holds the project vault did not answer. Press Check again.
        </Callout>
      )}
      {list.result?.ok && files.length === 0 && (
        <p className="text-sm text-muted" data-testid="own-script-empty">
          No scripts in the project vault yet. Add one to the vault (for example
          deploy/&lt;key&gt;/deploy-uat.sh), then press Check again.
        </p>
      )}
      {files.length > 0 && (
        <fieldset className="flex flex-col gap-1">
          <legend className="sr-only">Choose your deploy script</legend>
          {files.map((f) => {
            const why = unpickableReason(f);
            return (
              <label
                key={f.path}
                className="flex items-start gap-2 rounded-control border border-line p-2 text-sm"
                data-testid="own-script-row"
              >
                <input
                  type="radio"
                  name="own-script"
                  checked={value?.path === f.path}
                  disabled={!!why}
                  onChange={() => pick(f)}
                />
                <span className="flex flex-col">
                  <span className="font-mono text-fg">{f.path}</span>
                  <span className="text-muted">
                    {f.size} bytes, sha256 {f.sha256.slice(0, 12)}
                  </span>
                  {why && <span className="text-warning">{why}</span>}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}
      {changed && value && current && (
        <Callout tone="warning" data-testid="own-script-changed">
          <p>
            Changed since approval: {value.path} was approved with sha256 {value.sha256.slice(0, 12)}, the
            vault now holds {current.sha256.slice(0, 12)}. Review the new version, then use it and approve
            again.
          </p>
          <Button size="sm" onClick={() => pick(current)} data-testid="own-script-use-new">
            Use this version
          </Button>
        </Callout>
      )}
      {value?.path && (
        <div className="flex flex-col gap-2 rounded-control bg-sunken p-3">
          <p className="text-sm text-fg">
            sha256{' '}
            <code className="break-all font-mono" data-testid="own-script-sha">
              {value.sha256}
            </code>
          </p>
          <Disclosure summary="Show the script" data-testid="own-script-content">
            {file.result?.ok && file.result.file?.content !== undefined ? (
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap font-mono text-xs">
                {file.result.file.content}
              </pre>
            ) : file.result?.ok && file.result.fileError ? (
              <p className="text-sm text-warning">{file.result.fileError}</p>
            ) : (
              <Spinner inline label="Loading the script" />
            )}
          </Disclosure>
          <TextInput
            label="Arguments (optional)"
            value={value.args}
            placeholder="--env uat"
            hint="Fixed arguments, separated by spaces. The script also gets AOM_DEPLOY_* variables from its environment."
            autoCapitalize="none"
            spellCheck={false}
            error={arg ? `"${arg}": letters, digits and . _ / : = @ + , % - only` : undefined}
            onChange={(e) => onChange({ ...value, args: e.target.value })}
            data-testid="own-script-args"
          />
          <fieldset className="flex flex-col gap-1" data-testid="own-script-services">
            <legend className="text-sm font-medium text-fg">
              Services your script updates (put back if the update fails)
            </legend>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked disabled /> {appService} (your app, always)
            </label>
            {services.map((s) => (
              <label key={s} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={value.services.includes(s)}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      services: e.target.checked
                        ? [...value.services, s]
                        : value.services.filter((x) => x !== s),
                    })
                  }
                />
                {s}
              </label>
            ))}
          </fieldset>
          <p className="text-xs text-muted">
            Only these services are put back when the script fails or the site does not become healthy. Files,
            volumes and the database are not rolled back.
          </p>
        </div>
      )}
    </div>
  );
}
