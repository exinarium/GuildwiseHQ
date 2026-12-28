import {
  type BackendId,
  backendDef,
  overrideLabel,
  type ReportedBackend,
  type WorkstationDto,
} from '@aom/shared';
import { useState } from 'react';
import { useSetModelOverride } from '../../api/queries/workstations.ts';
import { useCeoName } from '../ceo/useCeoName.ts';
import { Badge, Button, Callout, ErrorBox, TextInput } from '../ui.tsx';

/** The badge the workstation card and the agents show while the switch is on. */
export function ModelOverrideBadge({
  label,
  testId = 'ws-model-override',
}: {
  label: string;
  testId?: string;
}) {
  return (
    <Badge
      tone="warning"
      data-testid={testId}
      title="Every agent on this computer runs on this backend and model; each agent's own model comes back when it is turned off."
    >
      Computer override: {label}
    </Badge>
  );
}

/**
 * "Run every agent on this computer on one backend and model" (owner only). Stored on the workstation, never on the
 * agents: turning it off gives every agent its own model back on its next shift.
 */
export function WorkstationModelSwitch({
  w,
  backends,
  canEdit,
}: {
  w: WorkstationDto;
  backends: ReportedBackend[];
  canEdit: boolean;
}) {
  const set = useSetModelOverride(w.id);
  const ceoName = useCeoName();
  const current = w.modelOverride ?? null;
  const usable = backends.filter((b) => !b.problem);
  const [backend, setBackend] = useState<string>(usable[0]?.id ?? '');
  const [model, setModel] = useState('');
  if (w.mode === 'office') return null;
  const chosen = usable.find((b) => b.id === backend);
  const models = (chosen?.models ?? []).map((m) => (typeof m === 'string' ? m : m.id));
  const pickedModel = model || models[0] || '';
  const reported = current ? backends.some((b) => b.id === current.backend) : true;
  return (
    <div className="mt-3" data-testid="ws-model-switch">
      <p className="mb-1 text-xs font-medium text-subtle">
        Run every agent on this computer on one backend and model
      </p>
      {current ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm" data-testid="ws-model-switch-on">
            Every agent on this computer runs on <strong>{overrideLabel(current)}</strong>. Each agent's own
            model is kept and comes back when you turn this off.
          </p>
          {!reported && (
            <Callout tone="warning">
              {backendDef(current.backend)?.label ?? current.backend} is not set up on this computer: shifts
              fail until it is (they never fall back to Claude).
            </Callout>
          )}
          {canEdit && (
            <div>
              <Button
                data-testid="ws-model-switch-off"
                disabled={set.isPending}
                onClick={() => set.mutate({ override: null })}
              >
                Turn off
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-muted">
            Off: each agent runs on its own model. Turned on, every shift on this computer, {ceoName}'s and
            DevOps' included, runs on the backend you choose. On it, {ceoName} runs restricted; DevOps works
            on a gateway, on Bedrock or on Vertex AI. A card raised to a model this computer can run still
            runs on it. Use it for a team with no Claude account, such as a local model server.
          </p>
          {usable.length === 0 ? (
            <p className="text-sm text-muted" data-testid="ws-model-switch-none">
              Add a gateway, Bedrock or Vertex AI credential below first.
            </p>
          ) : (
            canEdit && (
              <div className="flex flex-wrap items-end gap-2">
                <label className="text-sm">
                  Backend{' '}
                  <select
                    data-testid="ws-model-switch-backend"
                    className="rounded border border-line px-2 py-1"
                    value={backend}
                    onChange={(e) => {
                      setBackend(e.target.value);
                      setModel('');
                    }}
                  >
                    {usable.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.label}
                      </option>
                    ))}
                  </select>
                </label>
                {models.length > 0 ? (
                  <label className="text-sm">
                    Model{' '}
                    <select
                      data-testid="ws-model-switch-model"
                      className="rounded border border-line px-2 py-1"
                      value={pickedModel}
                      onChange={(e) => setModel(e.target.value)}
                    >
                      {models.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <TextInput
                    label="Model"
                    data-testid="ws-model-switch-model"
                    placeholder="model id"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                  />
                )}
                <Button
                  data-testid="ws-model-switch-save"
                  disabled={set.isPending || !backend || !pickedModel.trim()}
                  onClick={() =>
                    set.mutate({ override: { backend: backend as BackendId, model: pickedModel.trim() } })
                  }
                >
                  Turn on
                </Button>
              </div>
            )
          )}
        </div>
      )}
      {set.error && <ErrorBox error={set.error} />}
    </div>
  );
}
