import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { type DevopsAuditEntry, DevopsAuditEntrySchema } from '@aom/shared';
import type { MaintenanceKind } from '../policy/maintenance.ts';
import { serverTakesMaintenance } from '../policy/maintenance-log.ts';
import { redactSecrets } from '../secrets/redact.ts';

/**
 * One action done (or refused) under the maintenance permission, written by the runner itself: one line in the
 * workstation's DevOps log file (`<data dir>/logs/devops-audit.jsonl`) and, for a server that takes maintenance entries,
 * the same entry to the workstation's and the organization's DevOps log. Never through `recordDevopsAudit` (which drops
 * maintenance entries on purpose: a session could forge them).
 */
export interface MaintenanceLogDeps {
  logFile: string;
  send: (entries: DevopsAuditEntry[]) => void;
  features: () => ReadonlySet<string>;
  now?: () => number;
}

export interface MaintenanceLogEvent {
  shiftId: string;
  orgId: string;
  kind: MaintenanceKind;
  decision: 'allowed' | 'refused';
  text: string;
}

export function maintenanceEntry(
  e: MaintenanceLogEvent,
  now: () => number = Date.now,
): DevopsAuditEntry | null {
  const parsed = DevopsAuditEntrySchema.safeParse({
    at: new Date(now()).toISOString(),
    sessionRef: (e.shiftId || 'maintenance').slice(0, 100),
    kind: 'maintenance',
    orgId: e.orgId.toLowerCase(),
    decision: e.decision,
    rule: e.kind,
    command: redactSecrets(e.text).slice(0, 2000),
  });
  return parsed.success ? parsed.data : null;
}

/** Writes and sends one entry. Returns the entry (null when it did not validate: nothing is written then). */
export function logMaintenance(d: MaintenanceLogDeps, e: MaintenanceLogEvent): DevopsAuditEntry | null {
  const entry = maintenanceEntry(e, d.now);
  if (!entry) return null;
  try {
    mkdirSync(dirname(d.logFile), { recursive: true });
    appendFileSync(d.logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // the server copy below is still sent
  }
  try {
    if (serverTakesMaintenance(d.features())) d.send([entry]);
  } catch {
    // offline: the local line stays
  }
  return entry;
}
