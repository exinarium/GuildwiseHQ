import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { type DevopsAuditEntry, MAINTENANCE_FEATURE } from '@aom/shared';
import { auditFile } from '../window/audit.ts';
import { type MaintenanceKind, maintenanceLogText, maintenanceOnFor } from './maintenance.ts';
import type { Policy } from './schema.ts';

/**
 * Forwards the maintenance permission's switches from the local `window/audit.log` to the server's DevOps log (the
 * workstation's and the organization's), as `devops.audit` entries of kind `maintenance`. One cursor per pairing, so
 * each server gets each line once, and only for the organizations that pairing offers.
 */

export const MAINTENANCE_LOG_CURSOR = 'maintenance-log-sent.json';
const MAX_PER_BATCH = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Cursor {
  ino: number;
  offset: number;
  /** The time of the last line sent (a rescan after the log was replaced skips lines at or before it). */
  lastTime?: string;
}

function readCursor(file: string): Cursor | null {
  try {
    const c = JSON.parse(readFileSync(file, 'utf8')) as Partial<Cursor>;
    if (typeof c.ino !== 'number' || typeof c.offset !== 'number' || c.offset < 0) return null;
    return {
      ino: c.ino,
      offset: c.offset,
      ...(typeof c.lastTime === 'string' ? { lastTime: c.lastTime } : {}),
    };
  } catch {
    return null;
  }
}

export interface MaintenanceBatch {
  entries: DevopsAuditEntry[];
  /** Advances the cursor past this batch (call once the frame is in the durable outbox). */
  commit: () => void;
}

/**
 * The maintenance lines not yet sent to this pairing's server, for the offered organizations only. Null when there is
 * nothing new. Lines for other organizations are skipped (and never sent to this server).
 */
export function pendingMaintenanceLog(
  policyRoot: string,
  cursorFile: string,
  offeredOrgs: ReadonlySet<string>,
): MaintenanceBatch | null {
  const file = auditFile(policyRoot);
  if (!existsSync(file)) return null;
  let st: ReturnType<typeof statSync>;
  let text: Buffer;
  const cur = readCursor(cursorFile);
  try {
    st = statSync(file);
    // nothing new since the last batch: skip reading the log
    if (cur && cur.ino === Number(st.ino) && cur.offset === st.size) return null;
    text = readFileSync(file);
  } catch {
    return null;
  }
  const rescan = !cur || cur.ino !== Number(st.ino) || cur.offset > text.length;
  let offset = rescan ? 0 : cur.offset;
  const skipUpTo = rescan ? cur?.lastTime : undefined;
  if (offset >= text.length) return null;
  const entries: DevopsAuditEntry[] = [];
  let lastTime = cur?.lastTime;
  let pos = offset;
  while (pos < text.length && entries.length < MAX_PER_BATCH) {
    const nl = text.indexOf(0x0a, pos);
    if (nl < 0) break; // a line still being written: wait for its end
    const line = text.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const action = e.action;
    const org = typeof e.target === 'string' ? e.target.toLowerCase() : '';
    const time = typeof e.time === 'string' ? e.time : '';
    if ((action !== 'maintenance.on' && action !== 'maintenance.off') || !UUID.test(org) || !time) continue;
    if (skipUpTo && time <= skipUpTo) continue;
    if (!offeredOrgs.has(org)) continue;
    const how = (e.after as { how?: unknown } | undefined)?.how;
    entries.push({
      at: time,
      sessionRef: 'maintenance',
      kind: 'maintenance',
      orgId: org,
      decision: 'allowed',
      rule: action,
      command: maintenanceLogText(action === 'maintenance.on', typeof how === 'string' ? how : undefined),
    });
    lastTime = time;
  }
  offset = pos;
  const next: Cursor = { ino: Number(st.ino), offset, ...(lastTime ? { lastTime } : {}) };
  const commit = () => {
    mkdirSync(dirname(cursorFile), { recursive: true });
    writeFileSync(cursorFile, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  };
  if (entries.length === 0) {
    // nothing for this server: still move past the lines read, so they are not read again
    if (!cur || offset !== cur.offset || rescan) commit();
    return null;
  }
  return { entries, commit };
}

/**
 * One action done (or refused) under the maintenance permission, as the DevOps log entry (the local log line and the
 * server's `devops.audit` entry). Built by the runner only, from names, ids and results: never a secret.
 */
export function maintenanceActionEntry(a: {
  orgId: string;
  kind: MaintenanceKind;
  sessionRef: string;
  decision: 'allowed' | 'refused';
  command: string;
  at?: string;
}): DevopsAuditEntry {
  return {
    at: a.at ?? new Date().toISOString(),
    sessionRef: a.sessionRef.slice(0, 80),
    kind: 'maintenance',
    orgId: a.orgId.toLowerCase(),
    decision: a.decision,
    rule: `maintenance:${a.kind}`,
    command: a.command.slice(0, 2000),
  };
}

/** The `safety.state` field: the permission per organization this pairing offers (display only). */
export function maintenanceState(policy: Policy, offeredOrgs: Iterable<string>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const id of offeredOrgs) {
    const org = id.toLowerCase();
    if (UUID.test(org)) out[org] = maintenanceOnFor(policy, org);
  }
  return out;
}

/** Whether the server stores maintenance entries and state (an older one rejects the log kind and the state field). */
export const serverTakesMaintenance = (features: ReadonlySet<string>): boolean =>
  features.has(MAINTENANCE_FEATURE);

/** The `safety.state` to send: with `maintenance` only for a server that announces the feature. */
export function withMaintenanceState<T extends object>(
  base: T,
  features: ReadonlySet<string>,
  policy: Policy,
  offeredOrgs: Iterable<string>,
): T | (T & { maintenance: Record<string, boolean> }) {
  return serverTakesMaintenance(features)
    ? { ...base, maintenance: maintenanceState(policy, offeredOrgs) }
    : base;
}
