import {
  contextWarning,
  DEFAULT_LOCAL_ENDPOINT_SHIFTS,
  DIRECT_RUNTIME,
  LOCAL_ENDPOINT_SHIFTS_MAX,
  type LocalEndpointSetting,
  type ReportedEndpoint,
  type WorkstationDto,
} from '@aom/shared';
import { useState } from 'react';
import { useSetLocalEndpointSettings } from '../../api/queries/providers.ts';
import { Button, Callout, ErrorBox, TextInput, useToast } from '../ui.tsx';

/** The local model endpoints the workstation's direct-model runtime reports (none from an older runner). */
export function endpointsOf(runtimes: WorkstationDto['runtimes']): ReportedEndpoint[] {
  return runtimes.find((r) => r.id === DIRECT_RUNTIME)?.endpoints ?? [];
}

const fmt = (n: number) => n.toLocaleString('en-US');

const USE_LABEL = { gateway: 'Gateway', 'openai-compatible': 'OpenAI-compatible endpoint' } as const;

/**
 * Local model endpoints (a llama-server, Ollama, LM Studio or vLLM on this computer or the private network): the context window
 * the server reports (or one entered by hand), a warning below the minimum shift prompts need, and how many shifts run on it at
 * once. Saving never waits for the server.
 */
export function LocalEndpoints({ w, canEdit }: { w: WorkstationDto; canEdit: boolean }) {
  const list = endpointsOf(w.runtimes);
  if (list.length === 0) return null;
  return (
    <div className="mt-3" data-testid="local-endpoints">
      <p className="mb-1 text-xs font-medium text-subtle">Local model endpoints</p>
      <p className="text-sm text-muted">
        Model servers on this computer or your network that agents here use. Shift prompts are 40k to 70k tokens, so
        a model needs a context window of at least 80,000 tokens.
      </p>
      <ul className="mt-2 flex flex-col gap-3">
        {list.map((e, i) => (
          <EndpointRow
            key={e.endpoint}
            w={w}
            e={e}
            index={i}
            canEdit={canEdit}
            setting={w.localEndpointSettings?.find((s) => s.endpoint === e.endpoint)}
          />
        ))}
      </ul>
    </div>
  );
}

function EndpointRow({
  w,
  e,
  index,
  canEdit,
  setting,
}: {
  w: WorkstationDto;
  e: ReportedEndpoint;
  index: number;
  canEdit: boolean;
  setting: LocalEndpointSetting | undefined;
}) {
  const set = useSetLocalEndpointSettings(w.id);
  const toast = useToast();
  const [manual, setManual] = useState(setting?.contextTokens ? String(setting.contextTokens) : '');
  const [limit, setLimit] = useState(String(setting?.maxShifts ?? DEFAULT_LOCAL_ENDPOINT_SHIFTS));
  const reported = e.context?.tokens;
  const manualTokens = /^\d+$/.test(manual.trim()) ? Number(manual.trim()) : null;
  const effective = reported ?? manualTokens ?? null;
  const warning = contextWarning(effective);
  const limitN = /^\d+$/.test(limit.trim()) ? Number(limit.trim()) : NaN;
  const limitOk = Number.isInteger(limitN) && limitN >= 1 && limitN <= LOCAL_ENDPOINT_SHIFTS_MAX;
  const manualOk = manual.trim() === '' || (manualTokens !== null && manualTokens >= 1024);
  const uses = [...new Set(e.uses.map((u) => USE_LABEL[u.scope]))].join(', ');
  let size: string;
  if (e.context) {
    const by =
      e.context.source === 'model-metadata'
        ? "the model's training size; the server may run with less"
        : `reported by ${e.context.source}`;
    const slots = e.context.slots && e.context.slots > 1 ? `, per slot, ${e.context.slots} slots` : '';
    size = `${fmt(e.context.tokens)} tokens (${by}${slots})`;
  } else if (e.probe === 'pending') size = 'checking...';
  else if (setting?.contextTokens) size = `${fmt(setting.contextTokens)} tokens (entered by hand)`;
  else size = 'unknown';
  return (
    <li className="flex flex-col gap-2 text-sm" data-testid={`local-endpoint-${index}`}>
      <div>
        <code>{e.endpoint}</code> <span className="text-muted">used by {uses}</span>
      </div>
      <div>
        Context window: <span data-testid="local-endpoint-size">{size}</span>
      </div>
      {!e.context && canEdit && (
        <TextInput
          label="Context window (tokens)"
          hint="The server does not report its window: enter the size it runs with."
          inputMode="numeric"
          value={manual}
          data-testid="local-endpoint-context"
          onChange={(ev) => setManual(ev.target.value)}
        />
      )}
      {warning && (
        <Callout tone="warning" data-testid="local-endpoint-context-warning">
          {warning}
        </Callout>
      )}
      {canEdit ? (
        <div className="flex flex-wrap items-end gap-2">
          <TextInput
            label="Shifts at once on this endpoint"
            hint="More than 1 only when the server has as many parallel slots (llama-server --parallel); otherwise the shifts evict each other's cache."
            inputMode="numeric"
            value={limit}
            data-testid="local-endpoint-limit"
            onChange={(ev) => setLimit(ev.target.value)}
          />
          <Button
            variant="primary"
            disabled={!limitOk || !manualOk}
            loading={set.isPending}
            data-testid="local-endpoint-save"
            onClick={() =>
              set.mutate(
                {
                  endpoint: e.endpoint,
                  maxShifts: limitN,
                  contextTokens: e.context ? (setting?.contextTokens ?? null) : manualTokens,
                },
                { onSuccess: () => toast.success('Saved.') },
              )
            }
          >
            Save
          </Button>
        </div>
      ) : (
        <div>Shifts at once: {setting?.maxShifts ?? DEFAULT_LOCAL_ENDPOINT_SHIFTS}</div>
      )}
      <ErrorBox error={set.error} />
    </li>
  );
}
