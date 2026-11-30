import { homedir } from 'node:os';
import { join } from 'node:path';
import { checkFolder, type NeverListContext } from '../box/folder-check.ts';
import { pathGrantRefusal } from '../devops/guard.ts';
import { accountHome } from '../toolchain/user-install.ts';
import * as grants from './grants.ts';
import type { HeldRecord } from './held.ts';
import { type Policy, WRITE_FOLDERS_MAX } from './schema.ts';
import type { PolicyStore } from './store.ts';

/**
 * p8 (DESIGN "Decision"): "Yes, and always for these folders" on a held DevOps item that names write folders (p3 card 8,
 * `replay.writes`). Only the terminal (`approve --always-writes`) and Approvals on this computer call this, after the
 * compare-and-set of their LOCAL yes succeeded; a passkey decision, `devopsRequests: auto` and the server never reach it.
 * The folders are stored for the item's own organization and DevOps engineer (B1), each re-checked first.
 */

export interface AlwaysWritesTarget {
  orgId: string;
  agentId: string;
  writes: string[];
}

/**
 * The organization, DevOps engineer and write folders an "always" yes on `r` would remember, or why it cannot be given
 * (thrown, before anything is approved). The held version covers `writes`, `orgId` and `agent` (S2), so the record whose
 * version matched has exactly these.
 */
export function alwaysWritesTarget(r: HeldRecord): AlwaysWritesTarget {
  const writes = r.replay.writes ?? [];
  if (r.replay.type !== 'shift.start' || !writes.length)
    throw new Error(
      `"always" applies only to a DevOps item that names folders to write in, not to ${r.kind}`,
    );
  const body = (r.replay.body ?? {}) as { orgId?: unknown; agent?: { agentId?: unknown } };
  const orgId = typeof body.orgId === 'string' ? body.orgId : '';
  const agentId = typeof body.agent?.agentId === 'string' ? body.agent.agentId : '';
  if (!grants.UUID_RE.test(orgId) || !grants.UUID_RE.test(agentId))
    throw new Error(
      'this item names no organization or DevOps engineer, so its folders cannot be remembered; approve it without "always"',
    );
  return { orgId, agentId, writes: [...writes] };
}

/** The never-list context of the runner that holds `r` (its data directory is `r.pairing`). */
export function neverListFor(r: Pick<HeldRecord, 'pairing'>, policyRoot: string): NeverListContext {
  return { home: homedir(), policyRoot, runnerRoot: r.pairing, worktrees: join(r.pairing, 'worktrees') };
}

/**
 * Each folder by its real location (a missing one by its deepest existing parent), kept only under a current ceiling
 * root, off the never-list and off the write deny lists (`pathGrantRefusal`): the checks the box start repeats.
 */
export function checkWriteFolders(
  folders: readonly string[],
  policy: Policy,
  nl: NeverListContext,
): { ok: string[]; refused: Array<{ path: string; reason: string }> } {
  const ok: string[] = [];
  const refused: Array<{ path: string; reason: string }> = [];
  for (const f of folders) {
    const c = checkFolder(f, policy.ceiling.mountRoots, nl, { allowMissing: true });
    if (!c.ok) {
      refused.push({ path: f, reason: c.reason });
      continue;
    }
    const deny = pathGrantRefusal(c.real, { ...nl, accountHome: accountHome() });
    if (deny) {
      refused.push({ path: f, reason: `${f} is never opened for writing: ${deny}` });
      continue;
    }
    if (!ok.includes(c.real)) ok.push(c.real);
  }
  return { ok, refused };
}

/** Before the yes: why the list of (organization, engineer) has no room for these folders, or null. */
export function writeFoldersRoom(policy: Policy, t: AlwaysWritesTarget, nl: NeverListContext): string | null {
  const { ok } = checkWriteFolders(t.writes, policy, nl);
  const cur = policy.devops.writeFolders?.[t.orgId];
  const kept = cur && cur.agentId === t.agentId ? cur.folders : [];
  const total = new Set([...kept, ...ok]).size;
  return total > WRITE_FOLDERS_MAX
    ? `DevOps already writes ${kept.length} remembered folder${kept.length === 1 ? '' : 's'} for this organization (at most ${WRITE_FOLDERS_MAX}). Remove one on Approvals on this computer or with \`devops write-folders remove\`, or approve without "always".`
    : null;
}

/**
 * After the compare-and-set: re-checks the folders against the policy as it is now and stores those that pass, inside
 * one policy update. A full list throws (nothing stored). Returns what was stored and what was refused.
 */
export function rememberWriteFolders(
  store: PolicyStore,
  t: AlwaysWritesTarget,
  nl: NeverListContext,
): { stored: string[]; refused: Array<{ path: string; reason: string }> } {
  let result: { stored: string[]; refused: Array<{ path: string; reason: string }> } = {
    stored: [],
    refused: [],
  };
  store.update((p) => {
    if (p.devops.agents[t.orgId] !== t.agentId) throw new grants.NotGrantedEngineer();
    const { ok, refused } = checkWriteFolders(t.writes, p, nl);
    result = { stored: ok, refused };
    return ok.length ? grants.writeFoldersAdd(p, t.orgId, t.agentId, ok) : undefined;
  });
  return result;
}

/** The text that says what "always" does, naming the organization and its DevOps engineer. */
export function alwaysWritesText(t: AlwaysWritesTarget): string {
  return [
    `With "always", these folders stay writable for every DevOps request of organization ${t.orgId} by DevOps engineer ${t.agentId} on this computer, until removed on Approvals on this computer or with \`devops write-folders remove\`:`,
    ...t.writes.map((w) => `  ${w}`),
  ].join('\n');
}
