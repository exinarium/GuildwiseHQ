import {
  CARD_LABEL,
  KEEP_REASON_LABEL,
  KEEP_REJECTED_LABEL,
  KEEP_UNTIL_LABEL,
  LABEL,
  REQUEST_LABEL,
  SHIFT_LABEL,
} from '../box/docker-proxy.js';

/**
 * Containers a DevOps shift starts through the gatekeeper carry the request label (see box/docker-proxy.ts). This
 * module stops and removes them when the request ends or a keep expires, and lists what is left behind for hygiene.
 * It takes a Docker Engine API client (`dockerApi(socket)`) so tests can pass a fake daemon.
 */

/** The hygiene age threshold: an unlabelled container older than this is listed. One constant. */
export const DEVOPS_CONTAINER_REPORT_AGE_MS = 3 * 24 * 3_600_000;

export type DockerCall = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ status: number; json: unknown }>;

export interface ContainerLog {
  info(msg: string): void;
  warn(msg: string): void;
}

export interface Removal {
  id: string;
  name: string;
  image: string;
  requestId?: string;
  reason: string;
  ok: boolean;
  error?: string;
}

export interface KeptContainer {
  id: string;
  name: string;
  image: string;
  until: string;
  reason: string;
}

export interface ListedContainer {
  id: string;
  name: string;
  image: string;
  createdAt: number; // ms
  state: string;
  labels: Record<string, string>;
  ports: string[];
}

export type AuditFn = (e: { requestId: string; name: string; reason: string }) => void;

interface TeardownOpts {
  instance: string;
  now: () => number;
  log: ContainerLog;
  audit?: AuditFn;
}

const filterQuery = (labels: string[]): string =>
  `all=true&filters=${encodeURIComponent(JSON.stringify({ label: labels }))}`;

function toListed(raw: unknown): ListedContainer | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.Id !== 'string') return null;
  const names = Array.isArray(r.Names) ? r.Names : [];
  const name = typeof names[0] === 'string' ? names[0].replace(/^\//, '') : r.Id.slice(0, 12);
  const labels: Record<string, string> = {};
  if (r.Labels && typeof r.Labels === 'object')
    for (const [k, v] of Object.entries(r.Labels as Record<string, unknown>))
      if (typeof v === 'string') labels[k] = v;
  const ports = (Array.isArray(r.Ports) ? r.Ports : [])
    .map((p) => {
      const o = p as Record<string, unknown>;
      if (typeof o.PrivatePort !== 'number') return null;
      const pub =
        typeof o.PublicPort === 'number'
          ? `${typeof o.IP === 'string' ? `${o.IP}:` : ''}${o.PublicPort}->`
          : '';
      return `${pub}${o.PrivatePort}/${typeof o.Type === 'string' ? o.Type : 'tcp'}`;
    })
    .filter((x): x is string => !!x);
  return {
    id: r.Id,
    name,
    image: typeof r.Image === 'string' ? r.Image : '',
    createdAt: typeof r.Created === 'number' ? r.Created * 1000 : 0,
    state: typeof r.State === 'string' ? r.State : '',
    labels,
    ports,
  };
}

async function list(api: DockerCall, query: string): Promise<ListedContainer[]> {
  const r = await api('GET', `/containers/json?${query}`);
  if (r.status !== 200 || !Array.isArray(r.json))
    throw new Error(`listing containers failed (HTTP ${r.status})`);
  return r.json.map(toListed).filter((x): x is ListedContainer => !!x);
}

/** All containers matching a `/containers/json` query; throws when the daemon cannot list them. */
export const listContainers = list;

/** The container's valid keep (both labels, a date, a reason), or null. Expiry is not checked here. */
export function keepOf(c: ListedContainer): { until: number; reason: string } | null {
  const u = c.labels[KEEP_UNTIL_LABEL];
  const reason = c.labels[KEEP_REASON_LABEL]?.trim();
  if (!u || !reason) return null;
  const t = Date.parse(u);
  return Number.isNaN(t) ? null : { until: t, reason };
}

const keptOf = (c: ListedContainer, k: { until: number; reason: string }): KeptContainer => ({
  id: c.id,
  name: c.name,
  image: c.image,
  until: new Date(k.until).toISOString(),
  reason: k.reason,
});

/** Stop, then force-remove (also takes out unless-stopped/always containers). 404 and 409 are success. */
async function removeOne(
  api: DockerCall,
  c: ListedContainer,
  requestId: string | undefined,
  reason: string,
  o: TeardownOpts,
): Promise<Removal> {
  const base = { id: c.id, name: c.name, image: c.image, ...(requestId ? { requestId } : {}), reason };
  try {
    await api('POST', `/containers/${c.id}/stop?t=10`).catch(() => undefined);
    const r = await api('DELETE', `/containers/${c.id}?force=true&v=true`);
    if (r.status === 204 || r.status === 200 || r.status === 404 || r.status === 409) {
      o.log.info(
        `container teardown: removed ${c.name} (${c.id.slice(0, 12)}, ${c.image}) of DevOps request ${requestId?.slice(0, 8) ?? 'none'}: ${reason}`,
      );
      try {
        if (requestId) o.audit?.({ requestId, name: c.name, reason });
      } catch {}
      return { ...base, ok: true };
    }
    const msg = `HTTP ${r.status}`;
    o.log.warn(
      `container teardown: could not remove ${c.name} (${c.id.slice(0, 12)}) of request ${requestId ?? 'none'}: ${msg}`,
    );
    return { ...base, ok: false, error: msg };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    o.log.warn(
      `container teardown: could not remove ${c.name} (${c.id.slice(0, 12)}) of request ${requestId ?? 'none'}: ${msg}`,
    );
    return { ...base, ok: false, error: msg };
  }
}

/** The one remove routine (stop t=10, then DELETE force&v; 404/409 = already gone). Never throws. */
export const removeContainer = removeOne;

async function removeNetworks(api: DockerCall, requestId: string, o: TeardownOpts): Promise<void> {
  try {
    const r = await api(
      'GET',
      `/networks?filters=${encodeURIComponent(JSON.stringify({ label: [`${LABEL}=${o.instance}`, `${REQUEST_LABEL}=${requestId}`] }))}`,
    );
    if (r.status !== 200 || !Array.isArray(r.json)) return;
    for (const n of r.json as Array<{ Id?: string }>)
      if (n.Id) await api('DELETE', `/networks/${n.Id}`).catch(() => undefined);
  } catch {}
}

const ours = (instance: string, requestId: string): string[] => [
  `${LABEL}=${instance}`,
  `${REQUEST_LABEL}=${requestId}`,
];

/**
 * Every container of this runner labelled with `requestId` is stopped and removed; a valid keep that has not
 * expired is spared. Never throws: failures come back in `failed`.
 */
export async function teardownRequest(
  api: DockerCall,
  o: TeardownOpts & { requestId: string; reason: string },
): Promise<{ removed: Removal[]; kept: KeptContainer[]; failed: Removal[] }> {
  const out = { removed: [] as Removal[], kept: [] as KeptContainer[], failed: [] as Removal[] };
  let all: ListedContainer[];
  try {
    all = await list(api, filterQuery(ours(o.instance, o.requestId)));
  } catch (e) {
    o.log.warn(`container teardown: ${e instanceof Error ? e.message : String(e)} (request ${o.requestId})`);
    return out;
  }
  const now = o.now();
  for (const c of all) {
    const k = keepOf(c);
    if (k && k.until > now) {
      out.kept.push(keptOf(c, k));
      continue;
    }
    const r = await removeOne(api, c, o.requestId, k ? `keep expired: ${k.reason}` : o.reason, o);
    (r.ok ? out.removed : out.failed).push(r);
  }
  if (!out.kept.length && !out.failed.length) await removeNetworks(api, o.requestId, o);
  return out;
}

/** Kept containers past their `guildwise.keep.until` are removed (labels only, so a restart changes nothing). */
export async function expireKeptContainers(
  api: DockerCall,
  o: TeardownOpts,
): Promise<{ removed: Removal[]; failed: Removal[]; nextExpiry?: number }> {
  const out = {
    removed: [] as Removal[],
    failed: [] as Removal[],
    nextExpiry: undefined as number | undefined,
  };
  let all: ListedContainer[];
  try {
    all = await list(api, filterQuery([`${LABEL}=${o.instance}`, KEEP_UNTIL_LABEL]));
  } catch (e) {
    o.log.warn(`container teardown: ${e instanceof Error ? e.message : String(e)}`);
    return out;
  }
  const now = o.now();
  for (const c of all) {
    const k = keepOf(c);
    if (!k) continue;
    if (k.until > now) {
      out.nextExpiry = out.nextExpiry === undefined ? k.until : Math.min(out.nextExpiry, k.until);
      continue;
    }
    const r = await removeOne(api, c, c.labels[REQUEST_LABEL], `keep expired: ${k.reason}`, o);
    (r.ok ? out.removed : out.failed).push(r);
  }
  return out;
}

/** What a request leaves (valid keeps) and what is removed when it ends, now. Changes nothing. */
export async function requestContainers(
  api: DockerCall,
  o: { instance: string; requestId: string; now: () => number },
): Promise<{
  kept: KeptContainer[];
  removing: Array<{ id: string; name: string; image: string; keepRejected?: string }>;
}> {
  const all = await list(api, filterQuery(ours(o.instance, o.requestId)));
  const now = o.now();
  const kept: KeptContainer[] = [];
  const removing: Array<{ id: string; name: string; image: string; keepRejected?: string }> = [];
  for (const c of all) {
    const k = keepOf(c);
    if (k && k.until > now) kept.push(keptOf(c, k));
    else {
      const rej = c.labels[KEEP_REJECTED_LABEL];
      removing.push({ id: c.id, name: c.name, image: c.image, ...(rej ? { keepRejected: rej } : {}) });
    }
  }
  return { kept: kept.slice(0, 50), removing: removing.slice(0, 50) };
}

export type FindingWhy = 'unlabelled' | 'request_ended' | 'keep_expired' | 'run_env_ended';

/** What the server says about run environments (by id) and the run environment of DevOps requests (by request id). */
export interface RunEnvStates {
  envs: Record<string, { state: string; cardRef?: string | null } | null>;
  requests: Record<string, { envId: string; state: string; cardRef?: string | null } | null>;
}

/** The run (test) environments of this runner, for the hygiene scan. */
export interface HygieneRunEnvs {
  /** The run environment a container belongs to (a record the runner keeps, or its own run labels); null: none. */
  envOf(c: ListedContainer): { envId: string; cardRef?: string } | null;
  /** The environments that are live here right now (read again before each removal). */
  liveEnvIds(): ReadonlySet<string>;
  /** The server's answer; throws or answers {} when it cannot (then nothing is removed). */
  states(envIds: string[], requestIds: string[]): Promise<RunEnvStates>;
}

/** Only these (or no environment at all) let hygiene remove an environment's containers; any other state is live. */
const RUN_ENDED_STATES = new Set(['stopped', 'failed']);

export interface ContainerFinding {
  id: string;
  name: string;
  image: string;
  createdAt: string;
  state: string;
  ports: string[];
  labels: Record<string, string>;
  why: FindingWhy;
  detail: string;
}

export interface HygieneContainers {
  skipped?: string;
  removed: Array<{
    id: string;
    name: string;
    image: string;
    requestId?: string;
    reason: string;
    envId?: string;
    cardRef?: string;
    ports?: string[];
  }>;
  findings: ContainerFinding[];
  /** Leftover test containers removed under the maintenance permission (absent when it is off). */
  maintenance?: { removed: MaintenanceRemoval[]; refused?: string };
}

const SHOWN_LABEL = /^(guildwise\.|com\.docker\.compose\.(project|service)$)/;

/**
 * Hygiene: classify every container on the daemon. Containers of a finished request and expired keeps are removed
 * (the same teardown as above); an unlabelled container older than the threshold is only listed, never removed.
 */
export async function scanContainers(
  api: DockerCall,
  o: TeardownOpts & {
    /** Requests with a live shift or a held approval here: never touched. */
    activeRequestIds: ReadonlySet<string>;
    /** Host ports of the run manager's live environments. */
    runOwnedPorts: ReadonlySet<number>;
    /** Request ids → status on the server; absent or null when unknown (a failed ask answers {}). */
    requestStates: (ids: string[]) => Promise<Record<string, string | null>>;
    /** GWP-277: containers of ended run (test) environments. Absent: not looked at. */
    runEnvs?: HygieneRunEnvs;
  },
): Promise<HygieneContainers> {
  const out: HygieneContainers = { removed: [], findings: [] };
  let all = await list(api, 'all=true');
  const now = o.now();
  let runFailed: Array<{ c: ListedContainer; detail: string }> = [];
  if (o.runEnvs) {
    const swept = await sweepRunEnvContainers(api, all, o.runEnvs, o, out);
    all = swept.rest;
    runFailed = swept.failed;
  }
  const ids = [
    ...new Set(
      all
        .filter((c) => c.labels[LABEL] === o.instance && c.labels[REQUEST_LABEL])
        .map((c) => c.labels[REQUEST_LABEL] as string)
        .filter((id) => !o.activeRequestIds.has(id)),
    ),
  ].slice(0, 200);
  const states = ids.length
    ? await o.requestStates(ids).catch(() => ({}) as Record<string, string | null>)
    : {};
  const find = (c: ListedContainer, why: FindingWhy, detail: string): void => {
    if (out.findings.length >= 100) return;
    const labels = Object.fromEntries(
      Object.entries(c.labels)
        .filter(([k]) => SHOWN_LABEL.test(k))
        .slice(0, 20)
        .map(([k, v]) => [k, v.slice(0, 300)]),
    );
    out.findings.push({
      id: c.id.slice(0, 80),
      name: c.name.slice(0, 200),
      image: c.image.slice(0, 300),
      createdAt: new Date(c.createdAt || 0).toISOString(),
      state: c.state.slice(0, 40),
      ports: c.ports.slice(0, 20).map((p) => p.slice(0, 60)),
      labels,
      why,
      detail: detail.slice(0, 300),
    });
  };
  const hostPorts = (c: ListedContainer): number[] =>
    c.ports
      .map((p) => /(?:^|:)(\d+)->/.exec(p)?.[1])
      .filter((x): x is string => !!x)
      .map(Number);

  for (const f of runFailed) find(f.c, 'run_env_ended', f.detail);
  for (const c of all) {
    const runner = c.labels[LABEL];
    if (runner !== undefined && runner !== o.instance) continue;
    const requestId = runner === o.instance ? c.labels[REQUEST_LABEL] : undefined;
    if (requestId) {
      if (o.activeRequestIds.has(requestId)) continue;
      const k = keepOf(c);
      if (k && k.until > now) continue;
      const status = states[requestId];
      if (k) {
        const r = await removeOne(api, c, requestId, `keep expired: ${k.reason}`, o);
        if (r.ok) out.removed.push({ id: r.id, name: r.name, image: r.image, requestId, reason: r.reason });
        else
          find(
            c,
            'keep_expired',
            `keep expired ${new Date(k.until).toISOString()}; remove failed: ${r.error}`,
          );
        continue;
      }
      if (status === 'done' || status === 'failed' || status === 'cancelled') {
        const r = await removeOne(api, c, requestId, `hygiene: request ${status}, container left behind`, o);
        if (r.ok) out.removed.push({ id: r.id, name: r.name, image: r.image, requestId, reason: r.reason });
        else find(c, 'request_ended', `request ${status}; remove failed: ${r.error}`);
      }
      continue;
    }
    if (runner === o.instance && (c.labels['guildwise.project'] || c.labels['guildwise.role'])) continue;
    if (hostPorts(c).some((p) => o.runOwnedPorts.has(p))) continue;
    const age = now - c.createdAt;
    if (age <= DEVOPS_CONTAINER_REPORT_AGE_MS) continue;
    find(c, 'unlabelled', `no DevOps request label, ${Math.floor(age / 86_400_000)} days old`);
  }
  return out;
}

/** Under the maintenance permission a leftover test container must be at least this old (a paused request keeps its own). */
export const MAINTENANCE_LEFTOVER_MIN_AGE_MS = 6 * 60 * 60 * 1000;

export const MAINTENANCE_SWITCHED_OFF = 'maintenance permission switched off';

export interface MaintenanceSweepOpts extends TeardownOpts {
  orgId: string;
  /** Requests worked by a shift that is running here right now (NOT the ones held for approval). */
  inUseRequestIds: ReadonlySet<string>;
  /** Shifts running here right now: a container labelled with one of them is in use. */
  runningShiftIds: ReadonlySet<string>;
  /** Host ports of the run manager's live environments. */
  runOwnedPorts: ReadonlySet<number>;
  runEnvs?: Pick<HygieneRunEnvs, 'envOf' | 'liveEnvIds'>;
  /** The server: which of these request and environment ids belong to `orgId` on this workstation. Throws: nothing is removed. */
  scope: (requestIds: string[], envIds: string[]) => Promise<{ requests: string[]; envs: string[] }>;
  /** The grant check, asked again right before each removal (switching off takes effect at once). */
  allowed: () => boolean;
  dryRun?: boolean;
}

export interface MaintenanceRemoval {
  id: string;
  name: string;
  image: string;
  ageDays: number;
  requestId?: string;
  envId?: string;
  cardRef?: string;
  ok: boolean;
  error?: string;
}

export interface MaintenanceSweep {
  removed: MaintenanceRemoval[];
  kept: Array<{ name: string; why: string }>;
  /** Set when nothing (more) was removed: the server could not be asked, or the permission was switched off. */
  refused?: string;
}

/**
 * Under the maintenance permission (kind `test.container.cleanup`): removes the leftover test containers of ONE
 * organization on this computer, also those the routine hygiene keeps because their request still looks open. A
 * container goes only when all hold: made by this runner; a test container (a DevOps request or a run environment; never
 * an agent box or a project service); the server confirms it belongs to `orgId`; no running shift here uses it; no valid
 * keep; older than six hours; and the permission is still on right before it is removed. Named volumes and images are
 * never removed. Never throws.
 */
export async function maintenanceContainerSweep(
  api: DockerCall,
  o: MaintenanceSweepOpts,
): Promise<MaintenanceSweep> {
  const out: MaintenanceSweep = { removed: [], kept: [] };
  if (!o.allowed()) return { ...out, refused: MAINTENANCE_SWITCHED_OFF };
  let all: ListedContainer[];
  try {
    all = await list(api, filterQuery([`${LABEL}=${o.instance}`]));
  } catch (e) {
    return {
      ...out,
      refused: `the containers could not be listed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  type Cand = { c: ListedContainer; requestId?: string; envId?: string; cardRef?: string };
  const cands: Cand[] = [];
  const perRequest = new Map<string, number>();
  for (const c of all) {
    if (c.labels[LABEL] !== o.instance) continue;
    if (c.labels['guildwise.project'] || c.labels['guildwise.role']) continue;
    const requestId = c.labels[REQUEST_LABEL] || undefined;
    if (requestId) perRequest.set(requestId, (perRequest.get(requestId) ?? 0) + 1);
    const env = o.runEnvs?.envOf(c) ?? null;
    if (!requestId && !env) continue;
    cands.push({
      c,
      ...(requestId ? { requestId } : {}),
      ...(env ? { envId: env.envId, ...(env.cardRef ? { cardRef: env.cardRef } : {}) } : {}),
    });
  }
  if (cands.length === 0) return out;
  const requestIds = [...new Set(cands.flatMap((x) => (x.requestId ? [x.requestId] : [])))].slice(0, 200);
  const envIds = [...new Set(cands.flatMap((x) => (x.envId ? [x.envId] : [])))].slice(0, 200);
  let scope: { requests: Set<string>; envs: Set<string> };
  try {
    const s = await o.scope(requestIds, envIds);
    scope = { requests: new Set(s.requests), envs: new Set(s.envs) };
  } catch (e) {
    o.log.warn(
      `maintenance: the server could not say which test containers belong to the organization: ${String(e)}`,
    );
    return { ...out, refused: 'the server could not say which test containers belong to this organization' };
  }
  const hostPorts = (c: ListedContainer): number[] =>
    c.ports
      .map((p) => /(?:^|:)(\d+)->/.exec(p)?.[1])
      .filter((x): x is string => !!x)
      .map(Number);
  const removedPerRequest = new Map<string, number>();
  for (const x of cands) {
    const { c } = x;
    const keep = (why: string) => out.kept.push({ name: c.name, why });
    // every id the container carries must be this organization's (unknown or another organization: never)
    if ((x.requestId && !scope.requests.has(x.requestId)) || (x.envId && !scope.envs.has(x.envId))) continue;
    if (x.requestId && o.inUseRequestIds.has(x.requestId)) {
      keep('its request is being worked on here');
      continue;
    }
    const shift = c.labels[SHIFT_LABEL];
    if (shift && o.runningShiftIds.has(shift)) {
      keep('a running shift uses it');
      continue;
    }
    if (hostPorts(c).some((p) => o.runOwnedPorts.has(p))) {
      keep('a live test environment uses its port');
      continue;
    }
    const k = keepOf(c);
    const now = o.now();
    if (k && k.until > now) {
      keep(`kept until ${new Date(k.until).toISOString()}: ${k.reason}`);
      continue;
    }
    const age = now - c.createdAt;
    if (!c.createdAt || age < MAINTENANCE_LEFTOVER_MIN_AGE_MS) {
      keep('less than six hours old');
      continue;
    }
    if (x.envId && o.runEnvs?.liveEnvIds().has(x.envId)) {
      keep('its test environment is running');
      continue;
    }
    const ageDays = Math.floor(age / 86_400_000);
    const base = {
      id: c.id,
      name: c.name,
      image: c.image,
      ageDays,
      ...(x.requestId ? { requestId: x.requestId } : {}),
      ...(x.envId ? { envId: x.envId } : {}),
      ...(x.cardRef ? { cardRef: x.cardRef.slice(0, 40) } : {}),
    };
    if (o.dryRun) {
      out.removed.push({ ...base, ok: true });
      continue;
    }
    // the permission is read again right before each removal: switched off, nothing more goes
    if (!o.allowed()) {
      out.refused = MAINTENANCE_SWITCHED_OFF;
      break;
    }
    const r = await removeOne(api, c, x.requestId, 'maintenance permission: leftover test container', o);
    out.removed.push(r.ok ? { ...base, ok: true } : { ...base, ok: false, error: r.error ?? 'failed' });
    if (r.ok && x.requestId)
      removedPerRequest.set(x.requestId, (removedPerRequest.get(x.requestId) ?? 0) + 1);
  }
  for (const [requestId, n] of removedPerRequest)
    if (n === perRequest.get(requestId)) await removeNetworks(api, requestId, o);
  return out;
}

/**
 * GWP-277: containers of run (test) environments. A container whose environment the server reports stopped, failed
 * (also failed-to-stop) or unknown is removed with its anonymous volumes, unless the environment is live here. A live
 * environment's containers are never touched; when the server cannot be asked nothing is removed. Containers of a
 * DevOps request that served a run environment follow that environment (its keep ends with it). Returns the containers
 * the regular scan still looks at, and the removals that failed.
 */
async function sweepRunEnvContainers(
  api: DockerCall,
  all: ListedContainer[],
  runEnvs: HygieneRunEnvs,
  o: TeardownOpts & { activeRequestIds: ReadonlySet<string> },
  out: HygieneContainers,
): Promise<{ rest: ListedContainer[]; failed: Array<{ c: ListedContainer; detail: string }> }> {
  type Cand = { c: ListedContainer; envId?: string; cardRef?: string; requestId?: string };
  const cands: Cand[] = [];
  const rest: ListedContainer[] = [];
  const failed: Array<{ c: ListedContainer; detail: string }> = [];
  for (const c of all) {
    const runner = c.labels[LABEL];
    if (runner !== undefined && runner !== o.instance) {
      rest.push(c);
      continue;
    }
    const requestId = runner === o.instance ? c.labels[REQUEST_LABEL] : undefined;
    if (requestId && o.activeRequestIds.has(requestId)) {
      rest.push(c);
      continue;
    }
    const env = runEnvs.envOf(c);
    if (env) cands.push({ c, envId: env.envId, ...(env.cardRef ? { cardRef: env.cardRef } : {}) });
    else if (requestId) cands.push({ c, requestId });
    else rest.push(c);
  }
  if (cands.length === 0) return { rest, failed };
  const envIds = [...new Set(cands.flatMap((x) => (x.envId ? [x.envId] : [])))].slice(0, 200);
  const requestIds = [...new Set(cands.flatMap((x) => (x.requestId ? [x.requestId] : [])))].slice(0, 200);
  let states: RunEnvStates | null = null;
  try {
    states = await runEnvs.states(envIds, requestIds);
  } catch (e) {
    o.log.warn(`hygiene: the server could not say which test environments ended: ${String(e)}`);
  }
  for (const x of cands) {
    let envId = x.envId;
    let st: { state: string; cardRef?: string | null } | null | undefined;
    if (x.envId) st = states?.envs?.[x.envId];
    else if (x.requestId) {
      const r = states?.requests?.[x.requestId];
      if (!r) {
        // no run environment behind the request (or unknown): the request rules decide, as before
        rest.push(x.c);
        continue;
      }
      envId = r.envId;
      st = r;
    }
    // undefined: the server did not answer for it; never remove it as a test environment's (the old rules apply)
    if (st === undefined || !envId) {
      rest.push(x.c);
      continue;
    }
    const ended = st === null || RUN_ENDED_STATES.has(st.state);
    if (!ended || runEnvs.liveEnvIds().has(envId)) continue;
    const what = st === null ? 'gone' : st.state;
    const cardRef = st?.cardRef ?? x.cardRef ?? x.c.labels[CARD_LABEL];
    const requestId = x.c.labels[LABEL] === o.instance ? x.c.labels[REQUEST_LABEL] : undefined;
    const r = await removeOne(api, x.c, requestId, `hygiene: test environment ${what}`, o);
    if (r.ok) {
      out.removed.push({
        id: r.id,
        name: r.name,
        image: r.image,
        ...(requestId ? { requestId } : {}),
        reason: r.reason,
        envId,
        ...(cardRef ? { cardRef: cardRef.slice(0, 40) } : {}),
        ports: x.c.ports.slice(0, 20).map((p) => p.slice(0, 60)),
      });
    } else failed.push({ c: x.c, detail: `test environment ${what}; remove failed: ${r.error}` });
  }
  return { rest, failed };
}
