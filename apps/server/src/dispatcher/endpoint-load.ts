import {
  DEFAULT_LOCAL_ENDPOINT_SHIFTS,
  DIRECT_RUNTIME,
  type ReportedEndpoint,
  type ShiftEndpointIdentity,
  shiftEndpoint,
} from '@aom/shared';
import { type Queryable, rows } from '../db/sql.ts';
import { takesSlotSql } from '../runner-gateway/shift-limit.ts';

/** The local model endpoints a workstation's direct-model runtime reports (none from an older runner). */
export function reportedEndpoints(runtimes: unknown): ReportedEndpoint[] {
  if (!Array.isArray(runtimes)) return [];
  const rt = (runtimes as Array<{ id?: string; endpoints?: unknown }>).find((r) => r?.id === DIRECT_RUNTIME);
  return Array.isArray(rt?.endpoints) ? (rt.endpoints as ReportedEndpoint[]) : [];
}

/** What a dispatching pass needs of the endpoint limit. */
export interface EndpointGate {
  held(wsId: string, s: ShiftEndpointIdentity): boolean;
  add(wsId: string, s: ShiftEndpointIdentity): void;
}

export const NO_ENDPOINT_GATE: EndpointGate = { held: () => false, add: () => undefined };

interface Holder {
  ref: string | null;
  agent: string;
}

/**
 * How many slot-taking shifts run now on each local model endpoint of each workstation, against the limit its owner set (default
 * 1). Read from the shift rows at the start of a dispatcher pass (no in-memory state across passes); the pass adds each shift it
 * starts. Cloud backends map to no endpoint and are never held here (the workstation's own shift limit still applies).
 */
export class EndpointLoad {
  private readonly running = new Map<string, Holder[]>();

  private constructor(
    private readonly endpoints: Map<string, ReportedEndpoint[]>,
    private readonly limits: Map<string, number>,
  ) {}

  static empty(): EndpointLoad {
    return new EndpointLoad(new Map(), new Map());
  }

  static async load(db: Queryable, workstationIds?: readonly string[]): Promise<EndpointLoad> {
    const filter = workstationIds ? 'AND id = ANY($1::uuid[])' : '';
    const args = workstationIds ? [workstationIds] : [];
    const ws = await rows<{ id: string; runtimes: unknown }>(
      db,
      `SELECT id, runtimes FROM workstations WHERE status='active' ${filter}`,
      args,
    );
    const endpoints = new Map<string, ReportedEndpoint[]>();
    for (const w of ws) {
      const eps = reportedEndpoints(w.runtimes);
      if (eps.length) endpoints.set(w.id, eps);
    }
    const out = new EndpointLoad(endpoints, new Map());
    if (endpoints.size === 0) return out;
    const ids = [...endpoints.keys()];
    for (const s of await rows<{ workstation_id: string; endpoint: string; max_shifts: number }>(
      db,
      'SELECT workstation_id, endpoint, max_shifts FROM workstation_endpoint_settings WHERE workstation_id = ANY($1::uuid[])',
      [ids],
    ))
      out.limits.set(`${s.workstation_id}|${s.endpoint}`, Number(s.max_shifts));
    for (const s of await rows<{
      workstation_id: string;
      runtime: string;
      model: string;
      account_key: string | null;
      org_id: string | null;
      ref: string | null;
      agent: string | null;
    }>(
      db,
      `SELECT s.workstation_id, s.runtime, COALESCE(s.start_model, s.model) AS model, s.account_key, s.org_id,
              c.ref, a.name AS agent
         FROM shifts s LEFT JOIN cards c ON c.id = s.card_id LEFT JOIN agents a ON a.id = s.agent_id
        WHERE s.status <> 'ended' AND ${takesSlotSql('s')} AND s.workstation_id = ANY($1::uuid[])
        ORDER BY s.started_at`,
      [ids],
    ))
      out.add(
        s.workstation_id,
        { runtime: s.runtime, model: s.model, accountKey: s.account_key, orgId: s.org_id },
        { ref: s.ref, agent: s.agent ?? 'an agent' },
      );
    return out;
  }

  /** The local endpoint a shift would use on this workstation and its limit, or null (cloud). */
  endpointOf(wsId: string, s: ShiftEndpointIdentity): { endpoint: string; limit: number } | null {
    const ep = shiftEndpoint(s, this.endpoints.get(wsId));
    if (!ep) return null;
    return {
      endpoint: ep.endpoint,
      limit: this.limits.get(`${wsId}|${ep.endpoint}`) ?? DEFAULT_LOCAL_ENDPOINT_SHIFTS,
    };
  }

  /** The shift would use a local endpoint that already runs as many shifts as its limit allows. */
  held(wsId: string, s: ShiftEndpointIdentity): boolean {
    const e = this.endpointOf(wsId, s);
    return !!e && (this.running.get(`${wsId}|${e.endpoint}`)?.length ?? 0) >= e.limit;
  }

  /** Counts a shift just started (or found running). */
  add(wsId: string, s: ShiftEndpointIdentity, holder: Holder = { ref: null, agent: 'an agent' }): void {
    const e = this.endpointOf(wsId, s);
    if (!e) return;
    const k = `${wsId}|${e.endpoint}`;
    const list = this.running.get(k) ?? [];
    list.push(holder);
    this.running.set(k, list);
  }

  holders(wsId: string, endpoint: string): Holder[] {
    return this.running.get(`${wsId}|${endpoint}`) ?? [];
  }
}
