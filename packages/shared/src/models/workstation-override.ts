import { z } from 'zod';
import { BackendIdSchema, backendDef, backendModelId } from './backends.ts';

/**
 * Run every agent of one workstation on one Claude Code backend and model. Stored on the workstation, never on the
 * agents: switching it off gives every agent its own model back. Only ids are stored, never a secret.
 */
export const WorkstationModelOverrideSchema = z.object({
  backend: BackendIdSchema,
  /** The plain model id, without the backend prefix (it may itself contain `:`, `/` or `@`). */
  model: z.string().trim().min(1).max(200),
  effort: z.string().min(1).max(20).optional(),
});
export type WorkstationModelOverride = z.infer<typeof WorkstationModelOverrideSchema>;

/** The agent model the override stands for (`gateway:qwen3-coder`). Round-trips with splitBackendModel. */
export const overrideModelId = (o: Pick<WorkstationModelOverride, 'backend' | 'model'>): string =>
  backendModelId(o.backend, o.model);

/** `Gateway / qwen3-coder`. */
export const overrideLabel = (o: Pick<WorkstationModelOverride, 'backend' | 'model'>): string =>
  `${backendDef(o.backend)?.label ?? o.backend} / ${o.model}`;

/** A stored value read back from the database: a valid override, or null (off, or unreadable). */
export function parseWorkstationOverride(raw: unknown): WorkstationModelOverride | null {
  if (raw == null) return null;
  const r = WorkstationModelOverrideSchema.safeParse(raw);
  return r.success ? r.data : null;
}

export interface ModelRoute {
  runtime: string;
  model: string;
  effort?: string;
}

export type ExplicitRoute = { model: string; runtime?: string; effort?: string };

export type ResolvedRoute = ModelRoute & { source: 'own' | 'card' | 'workstation' };

/**
 * The route a shift or chat of an agent runs on.
 * - own: the agent's own route (or the CEO's configured model, or a chat's default choice)
 * - explicit: a card's model override, or a chat's message or thread choice (null: none)
 * - ws: the workstation's override (null: switched off)
 * - reachable(route): can this workstation run that route now
 *
 * Switched off this is exactly the card rule of before: the card wins when it is meant for the agent's runtime.
 * Switched on, an explicit choice wins only when the workstation can run it; otherwise the switch wins. The switch
 * itself is never tested: a broken backend fails loudly and never falls back to Claude. The agent's own effort is
 * not carried over to the switch (a local model may reject Claude's thinking settings).
 */
export function resolveRoute(
  own: ModelRoute,
  explicit: ExplicitRoute | null | undefined,
  ws: WorkstationModelOverride | null | undefined,
  reachable: (r: ModelRoute) => boolean,
): ResolvedRoute {
  if (!ws) {
    if (explicit?.model && (!explicit.runtime || explicit.runtime === own.runtime)) {
      const effort = explicit.effort ?? own.effort;
      return { runtime: own.runtime, model: explicit.model, ...(effort ? { effort } : {}), source: 'card' };
    }
    return { ...own, source: 'own' };
  }
  if (explicit?.model) {
    const effort = explicit.effort ?? own.effort;
    const r: ModelRoute = {
      runtime: explicit.runtime ?? own.runtime,
      model: explicit.model,
      ...(effort ? { effort } : {}),
    };
    if (reachable(r)) return { ...r, source: 'card' };
  }
  return {
    runtime: 'claude-code',
    model: overrideModelId(ws),
    ...(ws.effort ? { effort: ws.effort } : {}),
    source: 'workstation',
  };
}
