import { appendFileSync, chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RepairAudit } from '@aom/shared';
import { redactSecrets } from '../../redact.ts';
import { summarize } from './state.ts';
import type { RepairDeps, RepairResult } from './types.ts';

export const repairAuditFile = (dataDir: string): string => join(dataDir, 'logs', 'repair-audit.jsonl');

export interface RepairAuditLine {
  id: string;
  at: string;
  by: RepairDeps['by'];
  orgId?: string;
  card: { ref: string; projectKey: string; branch: string } | null;
  action: string;
  params: Record<string, unknown>;
  dryRun: boolean;
  decision: RepairResult['decision'];
  refusal?: { rule: string; text: string };
  before?: ReturnType<typeof summarize>;
  after?: ReturnType<typeof summarize>;
  backup?: { id: string; path: string };
  report: string;
  undoOf: string | null;
}

/** Appends the full record locally (mode 600) and sends the server copy (`devops.audit`, kind `repair`). */
export function writeRepairAudit(
  deps: RepairDeps,
  r: RepairResult,
  params: Record<string, unknown>,
  dryRun: boolean,
  undoOf: string | null,
): RepairAuditLine {
  const line: RepairAuditLine = {
    id: r.id,
    at: new Date(deps.now?.() ?? Date.now()).toISOString(),
    by: deps.by,
    ...(deps.orgId ? { orgId: deps.orgId } : {}),
    card: deps.card
      ? { ref: deps.card.ref, projectKey: deps.card.projectKey, branch: deps.card.branch }
      : null,
    action: r.action,
    params,
    dryRun,
    decision: r.decision,
    ...(r.refusal ? { refusal: r.refusal } : {}),
    ...(r.before ? { before: summarize(r.before) } : {}),
    ...(r.after ? { after: summarize(r.after) } : {}),
    ...(r.backupPath ? { backup: { id: r.id, path: r.backupPath } } : {}),
    report: r.report,
    undoOf,
  };
  const file = repairAuditFile(deps.dataDir);
  mkdirSync(join(deps.dataDir, 'logs'), { recursive: true });
  appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  if (deps.sendAudit && deps.card) {
    const repair: RepairAudit = {
      id: r.id,
      action: r.action,
      params,
      dryRun,
      decision: r.decision,
      card: { ref: deps.card.ref, projectKey: deps.card.projectKey },
      ...(r.refusal ? { refusalRule: r.refusal.rule } : {}),
      ...(line.before ? { before: line.before } : {}),
      ...(line.after ? { after: line.after } : {}),
      ...(r.backupPath ? { backupId: r.id } : {}),
      ...(undoOf ? { undoOf } : {}),
      ...(deps.by.kind === 'ceo'
        ? {
            by: { kind: 'ceo' as const, ...(deps.by.name ? { name: deps.by.name } : {}) },
            ...(deps.by.ground ? { ground: deps.by.ground } : {}),
          }
        : {}),
    };
    deps.sendAudit({
      kind: 'repair',
      sessionRef: deps.by.shiftId,
      shiftKind: 'devops',
      ...(deps.orgId ? { orgId: deps.orgId } : {}),
      decision: r.decision === 'refused' ? 'refused' : 'allowed',
      rule: r.refusal?.rule ?? `repair.${r.action}`,
      command: redactSecrets(r.report).slice(0, 2000),
      repair,
    });
  }
  return line;
}

/** This card's last `n` audit records (newest last). */
export function recentRepairAudit(dataDir: string, cardRef: string, n = 20): RepairAuditLine[] {
  let text = '';
  try {
    text = readFileSync(repairAuditFile(dataDir), 'utf8');
  } catch {
    return [];
  }
  const out: RepairAuditLine[] = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try {
      const v = JSON.parse(l) as RepairAuditLine;
      if (v.card?.ref === cardRef) out.push(v);
    } catch {}
  }
  return out.slice(-n);
}
