import { DeployExecPayloadSchema, normalizeRemoteUrl, urlHasPassword } from '@aom/shared';
import type { HeldRecord } from './held.ts';
import { cliHint } from './local-command.ts';
import type { PasskeyOfferRecord } from './passkey-store.ts';
import { PIN_COMMIT_ALL, type Policy, pinsCommitFor, WRITE_FOLDERS_MAX } from './schema.ts';
import { normalizeTargetId } from './target-id.ts';

/**
 * The pure operations on the local policy (easy-runner-setup): each takes a policy and returns the changed copy. The CLI
 * (`policy/cli.ts`, which keeps its terminal prompts), `setup` and the approvals page (`window/api.ts`, which may call
 * only its fixed allowlist [S1]) all write through these, and every write goes through `PolicyStore.update` (validated,
 * temp file plus rename, mode 600). Nothing here reads or writes a file.
 */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHA256_RE = /^[0-9a-f]{64}$/;

export function devopsGrant(p: Policy, orgId: string, agentId: string): Policy {
  return { ...p, devops: { ...p.devops, agents: { ...p.devops.agents, [orgId]: agentId } } };
}

export function devopsRevoke(p: Policy, orgId: string): Policy {
  const agents = { ...p.devops.agents };
  delete agents[orgId];
  // p8 (B1): the organization's remembered write folders go with its grant
  if (!p.devops.writeFolders?.[orgId]) return { ...p, devops: { ...p.devops, agents } };
  const writeFolders = { ...p.devops.writeFolders };
  delete writeFolders[orgId];
  return { ...p, devops: { ...p.devops, agents, writeFolders } };
}

/**
 * Maintenance permission on for one organization on this computer. Already on: unchanged (keeps the original `at`), so
 * a repeat changes nothing. Organization ids are kept in lowercase.
 */
export function maintenanceOn(p: Policy, orgId: string, now: number = Date.now()): Policy {
  if (!UUID_RE.test(orgId)) throw new Error('an organization id is a UUID');
  const id = orgId.toLowerCase();
  if (p.devops.maintenance?.[id]) return p;
  const maintenance = { ...(p.devops.maintenance ?? {}), [id]: { at: new Date(now).toISOString() } };
  return { ...p, devops: { ...p.devops, maintenance } };
}

/** Maintenance permission off for one organization: the entry goes, and an empty record goes too. */
export function maintenanceOff(p: Policy, orgId: string): Policy {
  const id = orgId.toLowerCase();
  if (!p.devops.maintenance || !Object.hasOwn(p.devops.maintenance, id)) return p;
  const maintenance = { ...p.devops.maintenance };
  delete maintenance[id];
  const { maintenance: _old, ...devops } = p.devops;
  if (Object.keys(maintenance).length === 0) return { ...p, devops };
  return { ...p, devops: { ...devops, maintenance } };
}

/**
 * p8: adds checked write folders for (organization, DevOps engineer). The caller has re-checked each one (ceiling, deny
 * lists) after the compare-and-set of a LOCAL yes. Only for the engineer granted the organization now (else
 * `NotGrantedEngineer`); a leftover entry of an earlier engineer (unused) is replaced. Refuses, changing nothing, when the list would pass
 * `WRITE_FOLDERS_MAX`: a remembered folder is never dropped silently.
 */
export function writeFoldersAdd(
  p: Policy,
  orgId: string,
  agentId: string,
  folders: readonly string[],
): Policy {
  if (!UUID_RE.test(orgId) || !UUID_RE.test(agentId))
    throw new Error(
      'the held item names no organization or DevOps engineer: nothing can be remembered for it',
    );
  // review S (grants.ts:44): only for the engineer granted now; a hold of an earlier engineer never replaces the current
  // engineer's folders (the yes then counts as Allow once)
  if (p.devops.agents[orgId] !== agentId) throw new NotGrantedEngineer();
  const cur = p.devops.writeFolders?.[orgId];
  const kept = cur && cur.agentId === agentId ? cur.folders : [];
  const next = [...kept];
  for (const f of folders) if (!next.includes(f)) next.push(f);
  if (next.length > WRITE_FOLDERS_MAX)
    throw new Error(
      `DevOps already writes ${kept.length} remembered folder${kept.length === 1 ? '' : 's'} for this organization (at most ${WRITE_FOLDERS_MAX}); remove one on Approvals on this computer or with \`devops write-folders remove\` first. Nothing was remembered.`,
    );
  return {
    ...p,
    devops: {
      ...p.devops,
      writeFolders: { ...(p.devops.writeFolders ?? {}), [orgId]: { agentId, folders: next } },
    },
  };
}

/** p8: the held item's DevOps engineer is not the one granted the organization on this computer now. */
export class NotGrantedEngineer extends Error {
  constructor() {
    super(
      "this item's DevOps engineer is not the one granted this organization on this computer now, so its folders were not remembered: the yes counts for this request only",
    );
  }
}

/** p8: removes one remembered write folder (only narrows; the organization's entry goes when it is empty). */
export function writeFolderRemove(p: Policy, orgId: string, path: string): Policy {
  const cur = p.devops.writeFolders?.[orgId];
  if (!cur?.folders.includes(path))
    throw new Error(`${path} is not a remembered DevOps write folder of ${orgId}`);
  const writeFolders = { ...(p.devops.writeFolders ?? {}) };
  const folders = cur.folders.filter((f) => f !== path);
  if (folders.length) writeFolders[orgId] = { ...cur, folders };
  else delete writeFolders[orgId];
  return { ...p, devops: { ...p.devops, writeFolders } };
}

/**
 * A12: the trust profile, set only on this computer (setup, the approvals page). Narrowing to strict also drops the
 * per-repository dependency installs, so a later widening does not silently bring them back.
 */
export function trustProfile(p: Policy, v: 'strict' | 'standard'): Policy {
  if (v === 'standard') return { ...p, trustProfile: v };
  const { dependencyInstallRepos: _dropped, ...rest } = p;
  return { ...rest, trustProfile: v };
}

/**
 * A12.4: the repositories (normalized remotes) whose dependency installs run without asking under Standard. `null` or
 * an empty list deletes the field.
 */
export function dependencyInstallRepos(p: Policy, ids: readonly string[] | null): Policy {
  const { dependencyInstallRepos: _old, ...rest } = p;
  if (!ids || ids.length === 0) return rest;
  return {
    ...rest,
    dependencyInstallRepos: Object.fromEntries([...new Set(ids)].sort().map((id) => [id, true as const])),
  };
}

/** quiet-approvals [D3]: checksum-checked tool downloads without asking (local only, never the website's switch). */
export function toolInstall(p: Policy, on: boolean): Policy {
  return { ...p, toolInstall: on };
}

/** quiet-approvals [B4]: the daily tidy-up as a fixed routine without asking (`run`) or after a local yes (`ask`). */
export function hygiene(p: Policy, mode: 'run' | 'ask'): Policy {
  return { ...p, hygiene: mode };
}

export function devopsInstall(p: Policy, on: boolean): Policy {
  return { ...p, devopsInstall: on };
}

export function devopsRequests(p: Policy, mode: 'ask' | 'auto'): Policy {
  return { ...p, devopsRequests: mode };
}

export function devopsAgentRequests(p: Policy, mode: 'ask' | 'deny'): Policy {
  return { ...p, devopsAgentRequests: mode };
}

/** The key `installScripts` uses for a repository: the normalized remote (github.com/owner/repo). */
export const repoScriptsKey = (url: string): string => normalizeRemoteUrl(url.trim());

export function repoScripts(p: Policy, url: string, allow: boolean): Policy {
  if (urlHasPassword(url)) throw new Error('a repository address with a password is refused');
  const key = repoScriptsKey(url);
  const installScripts = { ...p.installScripts };
  if (allow) installScripts[key] = true;
  else delete installScripts[key];
  return { ...p, installScripts };
}

export function formatterPin(p: Policy, hash: string, add: boolean): Policy {
  return {
    ...p,
    formatterPins: add ? [...new Set([...p.formatterPins, hash])] : p.formatterPins.filter((h) => h !== hash),
  };
}

export function deployMode(p: Policy, mode: 'ask' | 'off'): Policy {
  return { ...p, deploy: mode };
}

/** `deploy pin-commit on|off` without a target: pins of every deploy target (also new ones) bind the commit, or none. */
export function deployPinCommitAll(p: Policy, on: boolean): Policy {
  return { ...p, deployPinCommitTargets: on ? [PIN_COMMIT_ALL] : [] };
}

/** Built when thrown, so it shows the command of this computer as it is at that moment. */
export const pinCommitAllIsOn = (): string =>
  `every deploy target is bound to its commit. Turn that off first (\`${cliHint('deploy pin-commit off')}\`, or untick "Every target" on Approvals on this computer), then turn it on for the targets you want`;

/**
 * One deploy target's pins bind the commit (`on`) or not. Only that id changes. Turning one off while every target is
 * bound (`"*"`) is refused rather than silently rewriting the others.
 */
export function deployPinCommitTarget(p: Policy, targetId: string, on: boolean): Policy {
  const id = normalizeTargetId(targetId);
  if (id === null || !UUID_RE.test(id)) throw new Error('a deploy target id is a UUID');
  const cur = p.deployPinCommitTargets;
  if (!on && cur.includes(PIN_COMMIT_ALL)) throw new Error(pinCommitAllIsOn());
  // existing entries are normalised too (a hand-edited uppercase one): no case duplicates, and removal in any case works
  const kept = [...new Set(cur.map((t) => normalizeTargetId(t) ?? t))];
  const next = on ? [...new Set([...kept, id])] : kept.filter((t) => t !== id);
  return { ...p, deployPinCommitTargets: next };
}

export function deployUnpin(p: Policy, hashOrAll: string): Policy {
  return { ...p, deployPins: hashOrAll === 'all' ? [] : p.deployPins.filter((h) => h !== hashOrAll) };
}

/**
 * `approve --pin`: the held deploy's whole-command hash, and the commit-bound one when this deploy target's pins bind
 * the commit (`deployPinCommitTargets`).
 */
export function deployPinHeld(
  p: Policy,
  pin: NonNullable<HeldRecord['pin']>,
  targetId: string | null,
): Policy {
  const add = [pin.base, ...(pinsCommitFor(p, targetId) && pin.bound ? [pin.bound] : [])];
  return { ...p, deployPins: [...new Set([...p.deployPins, ...add])] };
}

/** The deploy target id of a held deploy (from the payload it replays), normalised (lowercase), or null. */
export function heldDeployTargetId(r: Pick<HeldRecord, 'replay'>): string | null {
  const body = (r.replay as { body?: { payload?: unknown } } | undefined)?.body;
  const parsed = DeployExecPayloadSchema.safeParse(body?.payload);
  return parsed.success ? normalizeTargetId(parsed.data.target.id) : null;
}

export function unsignedOrigin(p: Policy, origin: string, allow: boolean): Policy {
  return {
    ...p,
    allowUnsignedUpdatesFrom: allow
      ? [...new Set([...p.allowUnsignedUpdatesFrom, origin])]
      : p.allowUnsignedUpdatesFrom.filter((o) => o !== origin),
  };
}

/** Trusts one passkey the server offered (the caller removes the offer afterwards). */
export function passkeyTrust(p: Policy, o: PasskeyOfferRecord, now: number = Date.now()): Policy {
  return {
    ...p,
    passkeys: [
      ...p.passkeys.filter((k) => k.credentialId !== o.credentialId),
      {
        credentialId: o.credentialId,
        publicKey: o.publicKey,
        alg: o.alg,
        rpId: o.rpId,
        origin: new URL(o.origin).origin,
        name: o.name,
        trustedAt: new Date(now).toISOString(),
        signCount: 0,
        ...(o.workstationId ? { workstationId: o.workstationId } : {}),
      },
    ],
  };
}

/** Removes every trusted passkey whose credential id starts with `prefix` (the CLI takes a prefix). */
export function passkeyRemove(p: Policy, prefix: string): Policy {
  return { ...p, passkeys: p.passkeys.filter((k) => !k.credentialId.startsWith(prefix)) };
}

/** Removes the one trusted passkey with exactly this credential id (the approvals page). */
export function passkeyRemoveId(p: Policy, credentialId: string): Policy {
  return { ...p, passkeys: p.passkeys.filter((k) => k.credentialId !== credentialId) };
}

export function signingAddKey(p: Policy, key: { keyId: string; keyFile: string; autoSign: boolean }): Policy {
  return { ...p, signingKeys: [...p.signingKeys.filter((k) => k.keyId !== key.keyId), key] };
}

export function signingRemoveKey(p: Policy, keyId: string): Policy {
  return { ...p, signingKeys: p.signingKeys.filter((k) => k.keyId !== keyId.toUpperCase()) };
}
