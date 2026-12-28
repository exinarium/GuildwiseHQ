import { normalizeGatewayBaseUrl, type WorkstationDto } from '@aom/shared';
import { useState } from 'react';
import { useSetProviderKey } from '../../api/queries/providers.ts';
import { useSetModelOverride } from '../../api/queries/workstations.ts';
import { canSealHere } from '../../lib/secure.ts';
import { useCeoName } from '../ceo/useCeoName.ts';
import {
  type CredentialDraft,
  CredentialFields,
  draftProblem,
  emptyDraft,
  parseModelIds,
  secretOf,
} from '../providers/CredentialFields.tsx';
import { SecureContextNotice } from '../SecureContextNotice.tsx';
import { Button, Callout, ErrorBox, useToast } from '../ui.tsx';

/**
 * Claude Code is on this workstation but no Claude account can run there: none signed in, or every one expired. A runner
 * that reports no accounts (older) is not judged.
 */
export function hasNoClaudeAccount(w: WorkstationDto): boolean {
  const cc = w.runtimes.find((r) => r.id === 'claude-code');
  if (!cc) return false;
  if (cc.accounts?.length) return cc.accounts.every((a) => a.login !== 'ok');
  return cc.auth === 'expired';
}

type Choice = 'api-key' | 'local';

/**
 * Settings path of the installer's "another provider" choice (no Claude account here): a gateway or a local model server,
 * sealed in the browser for this runner like any backend credential, then the workstation switch turned on for it in the
 * same step. Bedrock and Vertex AI stay under "Claude Code on another backend".
 */
export function NoClaudeSetup({ w, canEdit }: { w: WorkstationDto; canEdit: boolean }) {
  const [open, setOpen] = useState(false);
  if (!canEdit || w.mode === 'office' || w.modelOverride || !hasNoClaudeAccount(w)) return null;
  return (
    <div className="mt-3" data-testid="no-claude-callout">
      <Callout tone="info">
        No Claude account on this computer. Your team can work on another provider or on a model server of
        your own instead.{' '}
        {!open && (
          <Button size="sm" data-testid="no-claude-open" onClick={() => setOpen(true)}>
            Use another provider
          </Button>
        )}
      </Callout>
      {open && <NoClaudeSetupForm w={w} onClose={() => setOpen(false)} />}
    </div>
  );
}

export function NoClaudeSetupForm({ w, onClose }: { w: WorkstationDto; onClose: () => void }) {
  const setKey = useSetProviderKey(w.id);
  const setOverride = useSetModelOverride(w.id);
  const toast = useToast();
  const ceoName = useCeoName();
  const [choice, setChoice] = useState<Choice>('local');
  const [draft, setDraft] = useState<CredentialDraft>(() => ({
    ...emptyDraft(),
    fields: { baseUrl: 'http://localhost:8080' },
  }));
  const models = parseModelIds(draft.models);
  const model = models[0] ?? '';
  const keyMissing = choice === 'api-key' && !(draft.fields.authToken ?? '').trim();
  const problem =
    draftProblem('gateway', draft) ??
    (keyMissing ? 'Paste the API key' : null) ??
    (model ? null : 'Enter the model the agents run on');
  const busy = setKey.isPending || setOverride.isPending;
  const save = () => {
    const m = model;
    setKey.mutate(
      { provider: 'gateway', key: secretOf('gateway', draft), models },
      {
        onSuccess: () =>
          setOverride.mutate(
            { override: { backend: 'gateway', model: m }, allowUnreported: true },
            {
              onSuccess: () => {
                const host = normalizeGatewayBaseUrl(draft.fields.baseUrl).url;
                toast.success(`Every agent on ${w.name} now runs on ${host} / ${m}`);
                onClose();
              },
            },
          ),
      },
    );
  };
  return (
    <div
      className="mt-2 flex flex-col gap-2 rounded-control border border-line p-3"
      data-testid="no-claude-dialog"
    >
      <fieldset className="flex flex-col gap-1 text-sm">
        <legend className="mb-1 text-xs font-medium text-subtle">Which AI should your agents use?</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={`no-claude-${w.id}`}
            checked={choice === 'api-key'}
            onChange={() => setChoice('api-key')}
            data-testid="no-claude-choice-api-key"
          />
          Another provider with an API key (an Anthropic-compatible service: OpenRouter, LiteLLM, your
          company's gateway)
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={`no-claude-${w.id}`}
            checked={choice === 'local'}
            onChange={() => setChoice('local')}
            data-testid="no-claude-choice-local"
          />
          A model server on this computer or your network, no account needed (llama-server, Ollama, vLLM, LM
          Studio)
        </label>
      </fieldset>
      <SecureContextNotice />
      <CredentialFields id="gateway" draft={draft} onChange={setDraft} testPrefix="no-claude" />
      <p className="text-xs text-muted">
        The first model id is the one the agents run on. Every agent on this computer, {ceoName} and the
        DevOps engineer included, then runs on this model. Each agent's own model is kept and comes back when
        you turn the switch off.
      </p>
      <div className="flex gap-2">
        <Button
          variant="primary"
          size="sm"
          loading={busy}
          disabled={!!problem || !canSealHere() || !w.connected}
          title={problem ?? (w.connected ? undefined : 'The computer is offline')}
          data-testid="no-claude-save"
          onClick={save}
        >
          Set up and run every agent on it
        </Button>
        <Button size="sm" variant="ghost" onClick={onClose} data-testid="no-claude-cancel">
          Cancel
        </Button>
      </div>
      <ErrorBox error={setKey.error ?? setOverride.error} />
    </div>
  );
}
