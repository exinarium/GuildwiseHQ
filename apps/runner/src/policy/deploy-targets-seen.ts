import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeployExecPayload } from '@aom/shared';
import { z } from 'zod';
import { checkSeal, sealIfKeyed } from './integrity.ts';
import { PIN_COMMIT_ALL, type Policy, pinsCommitFor } from './schema.ts';
import { writeFileAtomic } from './store.ts';
import { normalizeTargetId } from './target-id.ts';

/**
 * The deploy targets whose deploys reached this computer (`<policy dir>/deploy-targets.json`, sealed when a policy key
 * exists). Display only: it gives `deploy settings` and Approvals on this computer a name for each target id, so the
 * owner can bind one target's pins to the commit. It never decides anything: only `deployPinCommitTargets` does.
 */

export const DEPLOY_TARGETS_SEEN_FILE = 'deploy-targets.json';
export const DEPLOY_TARGETS_SEEN_MAX = 200;

const SeenTargetSchema = z.object({
  id: z.uuid(),
  name: z.string().max(80),
  kind: z.string().max(20),
  env: z.string().max(40),
  projectKey: z.string().max(10),
  seenAt: z.iso.datetime(),
});
export type SeenTarget = z.infer<typeof SeenTargetSchema>;

export class DeployTargetsSeen {
  constructor(readonly dir: string) {}

  private file(): string {
    return join(this.dir, DEPLOY_TARGETS_SEEN_FILE);
  }

  /** Newest first. A file without a good seal (when a key exists) lists nothing: ids still show, names do not. */
  list(): SeenTarget[] {
    try {
      const { check, body } = checkSeal(this.dir, JSON.parse(readFileSync(this.file(), 'utf8')));
      if (check !== 'ok' && check !== 'no_key') return [];
      const raw = body?.targets;
      if (!Array.isArray(raw)) return [];
      const out: SeenTarget[] = [];
      for (const t of raw) {
        const r = SeenTargetSchema.safeParse(t);
        if (r.success) out.push({ ...r.data, id: normalizeTargetId(r.data.id) ?? r.data.id });
      }
      return out;
    } catch {
      return [];
    }
  }

  /** A deploy for this target reached the gate. Best effort: a failure never stops the deploy. */
  record(p: Pick<DeployExecPayload, 'env' | 'projectKey' | 'target'>, now: Date = new Date()): void {
    const id = normalizeTargetId(p.target.id);
    if (id === null) return;
    try {
      const entry = SeenTargetSchema.parse({
        id,
        name: p.target.name,
        kind: p.target.kind,
        env: p.env,
        projectKey: p.projectKey,
        seenAt: now.toISOString(),
      });
      const targets = [entry, ...this.list().filter((t) => t.id !== entry.id)].slice(
        0,
        DEPLOY_TARGETS_SEEN_MAX,
      );
      writeFileAtomic(this.file(), `${JSON.stringify(sealIfKeyed(this.dir, { targets }), null, 2)}\n`, 0o600);
    } catch {
      // display only
    }
  }
}

/** One row per deploy target: those seen on this computer and those listed in the policy (a stale id included). */
export interface DeployTargetRow {
  id: string;
  name: string | null;
  env: string | null;
  kind: string | null;
  projectKey: string | null;
  pinCommit: boolean;
  seen: boolean;
}

export function deployTargetRows(p: Policy, seen: SeenTarget[]): DeployTargetRow[] {
  const rows: DeployTargetRow[] = [];
  for (const t of seen) {
    const id = normalizeTargetId(t.id) ?? t.id;
    if (rows.some((r) => r.id === id)) continue;
    rows.push({
      id,
      name: t.name,
      env: t.env,
      kind: t.kind,
      projectKey: t.projectKey,
      pinCommit: pinsCommitFor(p, id),
      seen: true,
    });
  }
  for (const raw of p.deployPinCommitTargets) {
    const id = normalizeTargetId(raw);
    if (id === null || id === PIN_COMMIT_ALL || rows.some((r) => r.id === id)) continue;
    rows.push({ id, name: null, env: null, kind: null, projectKey: null, pinCommit: true, seen: false });
  }
  return rows;
}
