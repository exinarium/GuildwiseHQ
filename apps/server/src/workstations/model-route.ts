import {
  type AgentRuntimeSpec,
  type ExplicitRoute,
  type ModelRoute,
  overrideLabel,
  parseWorkstationOverride,
  type ResolvedRoute,
  resolveRoute,
  type WorkstationModelOverride,
} from '@aom/shared';
import { one, type Queryable } from '../db/sql.ts';
import { accountForAgent } from '../dispatcher/accounts.ts';

/**
 * The workstation switch "run every agent on one backend and model" (GWP-462). The agents' own rows are never written:
 * the switch is applied here, when a gate looks at an agent and when a shift or chat is started.
 */
export interface WorkstationRouteContext {
  override: WorkstationModelOverride | null;
  runtimes: unknown;
  orgId?: string | null;
}

export async function workstationRouteContext(
  db: Queryable,
  workstationId: string | null | undefined,
): Promise<WorkstationRouteContext> {
  if (!workstationId) return { override: null, runtimes: [] };
  const ws = await one(db, 'SELECT model_override, runtimes FROM workstations WHERE id=$1', [workstationId]);
  return { override: parseWorkstationOverride(ws?.model_override), runtimes: ws?.runtimes ?? [] };
}

/** Can this workstation run this route now on its main account (the dispatcher's own test). */
export function routeReachable(r: ModelRoute, ctx: WorkstationRouteContext, now: Date): boolean {
  return (
    accountForAgent(
      undefined,
      null,
      { runtime: r.runtime, model: r.model, runtimes: ctx.runtimes, org_id: ctx.orgId },
      now,
    ) !== null
  );
}

/**
 * The explicit part of a chat turn's model (GWP-462, design D3.1): a message or thread choice is explicit and beats the
 * workstation's switch when this workstation can run it; a turn on the default choice (`fallback`: the agent's own model or
 * the CEO's chat default) is not, so it follows the switch. Effort aside.
 */
export function chatExplicit<C extends { runtime: string; model: string }>(
  chosen: C,
  fallback: { runtime?: unknown; model?: unknown },
  threadChoice?: unknown,
): C | null {
  if (threadChoice) return chosen;
  return chosen.runtime === fallback.runtime && chosen.model === fallback.model ? null : chosen;
}

/** The final route of a start: own route, an explicit (card or chat) choice, and the workstation switch. */
export function routeFor(
  own: ModelRoute,
  explicit: ExplicitRoute | null | undefined,
  ctx: WorkstationRouteContext,
  now: Date,
): ResolvedRoute {
  return resolveRoute(own, explicit, ctx.override, (r) => routeReachable(r, ctx, now));
}

/** The spec that is sent: runtime/model/effort from the route, `workstationOverride` set when the switch decided. */
export function routeSpec(
  spec: AgentRuntimeSpec,
  explicit: ExplicitRoute | null | undefined,
  ctx: WorkstationRouteContext,
  now: Date,
  own?: ModelRoute,
): AgentRuntimeSpec {
  const base: ModelRoute = own ?? {
    runtime: spec.runtime,
    model: spec.model,
    ...(spec.effort ? { effort: spec.effort } : {}),
  };
  const r = routeFor(base, explicit, ctx, now);
  const { workstationOverride: _drop, effort: _effort, ...rest } = spec;
  return {
    ...rest,
    runtime: r.runtime,
    model: r.model,
    ...(r.effort ? { effort: r.effort } : {}),
    ...(r.source === 'workstation' && ctx.override
      ? { workstationOverride: { backend: ctx.override.backend, model: ctx.override.model } }
      : {}),
  };
}

/**
 * The agent row as the dispatch gates must see it: runtime/model replaced while its workstation's switch is on (the
 * query selects `ws.model_override AS ws_model_override`). Never written back.
 */
export function effectiveAgentRow<T extends { runtime: string; model: string; ws_model_override?: unknown }>(
  a: T,
): T {
  const o = parseWorkstationOverride(a.ws_model_override);
  if (!o || (a as { own_runtime?: unknown }).own_runtime !== undefined) return a;
  const r = resolveRoute({ runtime: a.runtime, model: a.model }, null, o, () => false);
  return { ...a, runtime: r.runtime, model: r.model, own_runtime: a.runtime, own_model: a.model };
}

/**
 * The runtime and model a card shift of this (effective) agent row will start with, as the endpoint cap must count it:
 * the old card rule while the switch is off, else the same route the start computes.
 */
export function shiftRouteOf(
  row: {
    runtime: string;
    model: string;
    runtimes?: unknown;
    org_id?: string | null;
    ws_model_override?: unknown;
  },
  cardOverride: ExplicitRoute | null | undefined,
  now: Date,
): { runtime: string; model: string } {
  const override = parseWorkstationOverride(row.ws_model_override);
  const own = row as { own_runtime?: string; own_model?: string };
  const r = resolveRoute(
    { runtime: own.own_runtime ?? row.runtime, model: own.own_model ?? row.model },
    cardOverride ?? null,
    override,
    (x) => routeReachable(x, { override, runtimes: row.runtimes ?? [], orgId: row.org_id ?? null }, now),
  );
  return { runtime: r.runtime, model: r.model };
}

/** What the agents list shows next to the agent's own model while its workstation's switch is on. */
export function overrideBadge(raw: unknown): { backend: string; model: string; label: string } | null {
  const o = parseWorkstationOverride(raw);
  return o ? { backend: o.backend, model: o.model, label: overrideLabel(o) } : null;
}
