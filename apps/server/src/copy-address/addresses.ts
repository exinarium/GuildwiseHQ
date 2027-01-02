import { randomUUID } from 'node:crypto';
import {
  COPY_ADDRESS_CAPABILITY,
  type CopyAddressDto,
  copyAddressState,
  copyLabel,
  copyTag,
  type RunEnvState,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';

/** Where an address points right now: the environment, the computer and the port of its web page. */
export interface CopyTarget {
  addressId: string;
  orgId: string;
  projectId: string;
  envId: string;
  workstationId: string;
  port: number;
  envState: RunEnvState;
}

const WEB_NAMES = ['web', 'app', 'frontend'];

interface ServiceLike {
  name?: string;
  ports?: { name?: string; port?: number; url?: string }[];
  urls?: string[];
}

/** The port of the copy's web page: a service called web, app or frontend with an http url, else the first http port. */
export function webPortOf(services: unknown): number | null {
  const list = (Array.isArray(services) ? services : []) as ServiceLike[];
  const http = (s: ServiceLike) =>
    (s.ports ?? []).filter((p) => typeof p.port === 'number' && /^https?:\/\//.test(p.url ?? ''));
  for (const name of WEB_NAMES) {
    const hit = list.find((s) => s.name?.toLowerCase() === name && http(s).length > 0);
    if (hit) return http(hit)[0]?.port ?? null;
  }
  for (const s of list) {
    const p = http(s)[0];
    if (p?.port) return p.port;
  }
  return null;
}

/** The address of a subject: the starter of a project, or one card. Re-points the row when a new copy starts. */
export async function ensureCopyAddressIn(
  ctx: Ctx,
  tx: Queryable,
  i: {
    orgId: string;
    projectId: string;
    kind: 'starter' | 'card';
    cardId?: string | null;
    envId: string;
    workstationId: string;
  },
): Promise<string> {
  const now = ctx.clock.now();
  const cardId = i.kind === 'card' ? (i.cardId ?? null) : null;
  const existing = await one(
    tx,
    `SELECT id FROM copy_addresses WHERE project_id=$1 AND kind=$2
        AND COALESCE(card_id,'00000000-0000-0000-0000-000000000000') = COALESCE($3::uuid,'00000000-0000-0000-0000-000000000000')`,
    [i.projectId, i.kind, cardId],
  );
  if (existing) {
    await exec(tx, 'UPDATE copy_addresses SET env_id=$2, workstation_id=$3, updated_at=$4 WHERE id=$1', [
      existing.id,
      i.envId,
      i.workstationId,
      now,
    ]);
    ctx.services.copyAddresses?.forget();
    return existing.id as string;
  }
  const project = await one(tx, 'SELECT key FROM projects WHERE id=$1', [i.projectId]);
  const card = cardId ? await one(tx, 'SELECT ref FROM cards WHERE id=$1', [cardId]) : undefined;
  const ws = await one(tx, 'SELECT name FROM workstations WHERE id=$1', [i.workstationId]);
  const id = randomUUID();
  for (let attempt = 0; attempt < 8; attempt++) {
    const label = copyLabel({
      kind: i.kind,
      projectKey: String(project?.key ?? 'project'),
      cardRef: card ? String(card.ref) : null,
      computerName: String(ws?.name ?? 'computer'),
      tag: copyTag(),
    });
    const n = await exec(
      tx,
      `INSERT INTO copy_addresses (id, org_id, project_id, kind, card_id, label, env_id, workstation_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) ON CONFLICT (label) DO NOTHING`,
      [id, i.orgId, i.projectId, i.kind, cardId, label, i.envId, i.workstationId, now],
    );
    if (n === 1) return id;
  }
  throw new Error('could not make a free address label');
}

const ROW_SQL = `
  SELECT a.id, a.org_id, a.project_id, a.kind, a.card_id, a.label, a.env_id, a.workstation_id, a.updated_at,
         c.ref AS card_ref, e.state AS env_state, e.created_at AS env_created_at, e.last_error AS env_error,
         e.services_status AS env_services, w.name AS computer_name,
         (SELECT capabilities FROM workstation_capabilities wc WHERE wc.workstation_id = a.workstation_id) AS caps
    FROM copy_addresses a
    LEFT JOIN cards c ON c.id = a.card_id
    LEFT JOIN run_environments e ON e.id = a.env_id
    LEFT JOIN workstations w ON w.id = a.workstation_id`;

export function publicUrlOf(ctx: Ctx, label: string): { url: string; host: string } {
  const d = ctx.config.copy.domain;
  if (!d) return { url: '', host: '' };
  const host = `${label}.${d}`;
  return { url: `${ctx.config.copy.scheme}://${host}`, host };
}

function viewOf(ctx: Ctx, r: Row): CopyAddressDto {
  const online = !!ctx.services.runners.get(r.workstation_id ?? '');
  const caps = (r.caps ?? []) as string[];
  const { state, failure } = copyAddressState({
    featureOn: !!ctx.config.copy.domain,
    runnerCapable: caps.includes(COPY_ADDRESS_CAPABILITY),
    computerOnline: online,
    env: r.env_state
      ? {
          state: r.env_state as RunEnvState,
          createdAt: new Date(r.env_created_at),
          lastError: (r.env_error as string | null) ?? null,
          hasWebPort: webPortOf(r.env_services) !== null,
        }
      : null,
    now: ctx.clock.now(),
  });
  const { url, host } = publicUrlOf(ctx, r.label as string);
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind,
    card: r.card_id ? { id: r.card_id, ref: String(r.card_ref ?? '') } : null,
    url: state === 'failed' && failure?.code === 'no_domain' ? '' : url,
    host: state === 'failed' && failure?.code === 'no_domain' ? '' : host,
    computerName: (r.computer_name as string | null) ?? null,
    state,
    failure: failure ? { code: failure.code, detail: failure.detail } : null,
    // the starter's copy can be tried again; a card's copy belongs to the dispatcher
    canRetry: r.kind === 'starter' && state === 'failed',
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/** What the owner sees for each address of a project: the starter first, then the cards by ref. */
export async function copyAddressesOfProject(ctx: Ctx, projectId: string): Promise<CopyAddressDto[]> {
  const list = await rows(ctx.pool, `${ROW_SQL} WHERE a.project_id=$1`, [projectId]);
  return list
    .map((r) => viewOf(ctx, r))
    .sort((a, b) =>
      a.kind !== b.kind
        ? a.kind === 'starter'
          ? -1
          : 1
        : (a.card?.ref ?? '').localeCompare(b.card?.ref ?? '', 'en', { numeric: true }),
    );
}

export async function copyAddressView(ctx: Ctx, addressId: string): Promise<CopyAddressDto | null> {
  const r = await one(ctx.pool, `${ROW_SQL} WHERE a.id=$1`, [addressId]);
  return r ? viewOf(ctx, r) : null;
}

/** The row of a label, without its environment (access checks). */
export async function addressOfLabel(
  db: Queryable,
  label: string,
): Promise<{ id: string; orgId: string; projectId: string } | null> {
  const r = await one(db, 'SELECT id, org_id, project_id FROM copy_addresses WHERE label=$1', [label]);
  return r ? { id: r.id, orgId: r.org_id, projectId: r.project_id } : null;
}

/**
 * Where a request for this label goes, or null when the copy is not running (the address answers "not running"). Cached
 * for 5 s per label; `envChanged` drops the entry.
 */
export class CopyAddresses {
  private cache = new Map<string, { at: number; target: CopyTarget | null }>();

  private listeners: ((envId: string) => void)[] = [];

  constructor(private readonly ctx: Ctx) {}

  /** The listener asks to hear of every environment change (it drops that environment's keep-alive sockets). */
  onChange(fn: (envId: string) => void): void {
    this.listeners.push(fn);
  }

  async targetOf(label: string): Promise<CopyTarget | null> {
    const now = this.ctx.clock.now().getTime();
    const hit = this.cache.get(label);
    if (hit && now - hit.at < 5_000) return hit.target;
    const r = await one(
      this.ctx.pool,
      `SELECT a.id, a.org_id, a.project_id, a.env_id, e.workstation_id, e.state, e.services_status
         FROM copy_addresses a JOIN run_environments e ON e.id = a.env_id
        WHERE a.label=$1`,
      [label],
    );
    const port = r ? webPortOf(r.services_status) : null;
    const running = r && (r.state === 'healthy' || r.state === 'degraded') && port !== null;
    const target: CopyTarget | null = running
      ? {
          addressId: r.id,
          orgId: r.org_id,
          projectId: r.project_id,
          envId: r.env_id,
          workstationId: r.workstation_id,
          port: port as number,
          envState: r.state,
        }
      : null;
    this.cache.set(label, { at: now, target });
    if (this.cache.size > 2000) this.cache.clear();
    return target;
  }

  /** Drops every cached target (an address was re-pointed, or an environment changed). */
  forget(): void {
    this.cache.clear();
  }

  /** An environment changed state: its address is looked at again, and the pipes of one that stopped are closed. */
  envChanged(envId: string): void {
    // the answers are cheap to look up again: any change forgets them all (an address may now point somewhere else)
    this.forget();
    for (const fn of this.listeners) fn(envId);
    void this.ctx.services.copyDial?.envChanged(envId, this);
  }

  /** Whether the environment still serves (used to close pipes after a change). */
  async isServing(envId: string): Promise<boolean> {
    const r = await one(this.ctx.pool, 'SELECT state, services_status FROM run_environments WHERE id=$1', [
      envId,
    ]);
    return !!r && (r.state === 'healthy' || r.state === 'degraded') && webPortOf(r.services_status) !== null;
  }
}
