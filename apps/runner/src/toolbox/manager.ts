import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Platform } from '../toolchain/types.ts';
import type { UserInstaller, UserInstallPlan } from '../toolchain/user-install.ts';
import type { InstalledStore } from './installed.ts';
import {
  type TrustedTool,
  trustedEntry,
  trustedEntryFor,
  trustedFileFor,
  trustedPlatform,
  trustedUnsupported,
} from './trusted-list.ts';

/**
 * The tool manager. It never downloads by itself: a trusted tool becomes the existing `UserInstallPlan` (pinned url and
 * sha256 from the trusted list) and the existing installer stages, verifies, unpacks, moves it into the toolchains root
 * and links it. Who may install is decided here from the organization's policy and the computer's own level: the
 * stricter of the two wins, so a server can narrow what a computer does and never widen it.
 */

/** The organization's tool policy. `null` in a request: an older server, so today's behaviour. */
export type ToolPolicy = 'trusted' | 'ask' | 'never';
export type ComputerLevel = 'balanced' | 'strict' | 'setup';
export type ToolDecision = 'install' | 'ask' | 'refuse';

export interface ToolNeed {
  id: string;
  /** The version the project needs (exact, or its leading segments). Only an entry with that version is on the list. */
  version?: string;
  why?: string;
  /**
   * The caller's own check found the tool missing or broken (wrong version, npm missing beside Node.js, folder removed):
   * a stored record is then not reused, the tool goes through the decision and the install again.
   */
  missing?: boolean;
  /** The tool's display name ("Node.js"), shown on the Desk when the tool is not on the trusted list. Default: the id. */
  label?: string;
}

export interface EnsureCtx {
  projectId: string;
  orgId: string;
  policy: ToolPolicy;
  cardId?: string;
  agentId?: string;
  shiftId?: string;
}

export type ToolOutcome =
  | { id: string; status: 'reused' | 'installed'; version: string }
  | { id: string; status: 'held'; requestId: string }
  /** An off-list tool the owner approved: the caller installs it with the tool's own checksum-verified resolver. */
  | { id: string; status: 'approved'; requestId: string }
  | { id: string; status: 'declined'; requestId: string }
  | { id: string; status: 'refused'; reason: 'policy_never' }
  | {
      id: string;
      status: 'failed';
      code: 'download_failed' | 'checksum_failed' | 'unsupported' | 'not_allowed';
      detail: string;
      percent?: number;
    };

/**
 * The table: on a Balanced computer with the `trusted` policy an on-list tool installs with no question and anything
 * else asks; a Strict (or not yet set up) computer asks for every tool; `never` refuses.
 */
export function decide(level: ComputerLevel, policy: ToolPolicy, onList: boolean): ToolDecision {
  if (policy === 'never') return 'refuse';
  if (policy === 'trusted' && level === 'balanced' && onList) return 'install';
  return 'ask';
}

/**
 * Which kind of Desk answer may start an install. A relayed approval is accepted only for a trusted-list entry with a
 * pinned file (sha256) for this platform (any computer level), or for any tool on a Balanced computer; anything else on
 * a Strict (or not yet set up) computer needs the passkey or a local yes. `pinned` always comes from the runner's own
 * list, never from the server. Kept in one place so it is easy to change.
 */
export function relayAllowed(level: ComputerLevel, onList: boolean, pinned: boolean): boolean {
  return (onList && pinned) || level === 'balanced';
}

export interface ToolManagerDeps {
  store: InstalledStore;
  installer: UserInstaller;
  /** `<home>/.local/share/guildwise/toolchains`. */
  root: string;
  platform: Platform;
  arch: string;
  level(): ComputerLevel;
  /** The trusted list (default: the one that ships with the runner). */
  list?: readonly TrustedTool[];
  /** Raises the Desk item for a request; resolves when the server has it. */
  raise(req: {
    requestId: string;
    need: ToolNeed;
    label: string;
    version: string;
    sizeBytes: number;
    onList: boolean;
    needsPasskey: boolean;
    ctx: EnsureCtx;
  }): Promise<void>;
  log?(line: string): void;
  now?(): string;
}

function failureCode(detail: string): 'checksum_failed' | 'download_failed' {
  return /checksum mismatch/i.test(detail) ? 'checksum_failed' : 'download_failed';
}

export class ToolManager {
  constructor(private readonly d: ToolManagerDeps) {}

  list() {
    return this.d.store.list();
  }

  async ensure(needs: ToolNeed[], ctx: EnsureCtx): Promise<ToolOutcome[]> {
    const out: ToolOutcome[] = [];
    for (const need of needs) out.push(await this.one(need, ctx));
    return out;
  }

  private async one(need: ToolNeed, ctx: EnsureCtx): Promise<ToolOutcome> {
    const entry = trustedEntryFor(need.id, need.version, this.d.list);
    const version = entry?.version ?? need.version ?? '';
    const onList = entry !== null;
    const now = (this.d.now ?? (() => new Date().toISOString()))();
    const have = version && !need.missing ? this.d.store.find(need.id, version) : undefined;
    if (have && existsSync(have.path)) {
      this.d.store.record(
        { id: have.id, label: have.label, version, path: have.path, source: have.source },
        ctx.projectId,
        now,
      );
      return { id: need.id, status: 'reused', version };
    }
    const level = this.d.level();
    const decision = decide(level, ctx.policy, onList);
    if (decision === 'refuse') return { id: need.id, status: 'refused', reason: 'policy_never' };
    if (!entry) {
      // Only an answer for this very version counts: a yes for Node.js 22 does not install Node.js 24.
      const ok = this.d.store.approvedFor(need.id, ctx.projectId, version);
      if (ok) return { id: need.id, status: 'approved', requestId: ok.requestId };
      const declined = this.d.store.declinedFor(need.id, ctx.projectId, version);
      if (declined) return { id: need.id, status: 'declined', requestId: declined.requestId };
      // An off-list tool has no pinned file: it can only be asked for, never installed by the manager.
      return decision === 'ask'
        ? this.ask(need, ctx, need.label ?? need.id, version, 0, false, false, level)
        : this.notAllowed(need.id);
    }
    const file = trustedFileFor(entry, this.d.platform, this.d.arch);
    const approvedReq = this.d.store.approvedFor(need.id, ctx.projectId, entry.version);
    if (approvedReq) {
      // No pinned file for this platform: the tool's own checksum-verified resolver installs it, as before the list.
      return file
        ? this.install(entry, ctx, 'approved', approvedReq.requestId)
        : { id: need.id, status: 'approved', requestId: approvedReq.requestId };
    }
    const declinedReq = this.d.store.declinedFor(need.id, ctx.projectId, entry.version);
    if (declinedReq) return { id: need.id, status: 'declined', requestId: declinedReq.requestId };
    if (decision === 'ask')
      return this.ask(
        need,
        ctx,
        entry.label,
        entry.version,
        file?.sizeBytes ?? 0,
        true,
        file !== null,
        level,
      );
    if (!file) return { id: need.id, status: 'approved', requestId: '' };
    return this.install(entry, ctx, 'trusted', null);
  }

  private notAllowed(id: string): ToolOutcome {
    return { id, status: 'failed', code: 'not_allowed', detail: 'This tool is not on the trusted list.' };
  }

  private async ask(
    need: ToolNeed,
    ctx: EnsureCtx,
    label: string,
    version: string,
    sizeBytes: number,
    onList: boolean,
    pinned: boolean,
    level: ComputerLevel,
  ): Promise<ToolOutcome> {
    const open = this.d.store.waiting(need.id, version, ctx.projectId);
    if (open) return { id: need.id, status: 'held', requestId: open.requestId };
    const requestId = randomUUID();
    const platform = trustedPlatform(this.d.platform, this.d.arch) ?? `${this.d.platform}-${this.d.arch}`;
    this.d.store.addRequest({
      requestId,
      id: need.id,
      version,
      platform,
      projectId: ctx.projectId,
      orgId: ctx.orgId,
      ...(ctx.cardId ? { cardId: ctx.cardId } : {}),
      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      ...(ctx.shiftId ? { shiftId: ctx.shiftId } : {}),
      onList,
      state: 'waiting',
      raisedAt: (this.d.now ?? (() => new Date().toISOString()))(),
    });
    await this.d.raise({
      requestId,
      need,
      label,
      version,
      sizeBytes,
      onList,
      needsPasskey: !relayAllowed(level, onList, pinned),
      ctx,
    });
    return { id: need.id, status: 'held', requestId };
  }

  /**
   * Starts the install of a request the runner raised itself. Anything else is refused: the id, version and platform
   * come from the stored request, never from the message that approves it.
   */
  async approve(requestId: string, via: 'relay' | 'passkey' | 'local'): Promise<ToolOutcome> {
    const req = this.d.store.request(requestId);
    if (!req) return { id: '', status: 'failed', code: 'not_allowed', detail: 'Unknown request.' };
    if (req.state !== 'waiting')
      return { id: req.id, status: 'failed', code: 'not_allowed', detail: `The request is ${req.state}.` };
    const entry = trustedEntry(req.id, req.version, this.d.list);
    if (via === 'relay' && !this.relayOk(req)) {
      return { id: req.id, status: 'failed', code: 'not_allowed', detail: 'This answer needs your passkey.' };
    }
    if (!entry) {
      // Off the list: nothing is pinned here. The owner's yes lets the tool's own resolver run on the next check.
      this.d.store.setRequest(requestId, { state: 'approved' });
      return { id: req.id, status: 'approved', requestId };
    }
    return this.install(
      entry,
      { projectId: req.projectId, orgId: req.orgId, policy: 'ask' },
      'approved',
      requestId,
    );
  }

  /** An off-list tool installed by its own resolver after approval: records it and closes the request. */
  noteInstalled(
    id: string,
    label: string,
    version: string,
    path: string,
    projectId: string,
    requestId?: string,
  ): void {
    const now = (this.d.now ?? (() => new Date().toISOString()))();
    const byId = requestId ? this.d.store.request(requestId) : undefined;
    const req = byId?.state === 'approved' ? byId : this.d.store.approvedFor(id, projectId);
    this.d.store.record({ id, label, version, path, source: req ? 'approved' : 'trusted' }, projectId, now);
    if (req) this.d.store.setRequest(req.requestId, { state: 'installed' });
    this.d.store.clearFailed(id, projectId);
  }

  /**
   * The owner's yes for a request the runner raised itself: it is checked and marked approved; the install itself runs
   * in the next environment check (`ensure`), inside the same guards as every other install. Same checks as `approve`.
   */
  accept(requestId: string, via: 'relay' | 'passkey' | 'local'): ToolOutcome {
    const req = this.d.store.request(requestId);
    if (!req) return { id: '', status: 'failed', code: 'not_allowed', detail: 'Unknown request.' };
    if (req.state !== 'waiting')
      return { id: req.id, status: 'failed', code: 'not_allowed', detail: `The request is ${req.state}.` };
    if (via === 'relay' && !this.relayOk(req)) {
      return { id: req.id, status: 'failed', code: 'not_allowed', detail: 'This answer needs your passkey.' };
    }
    this.d.store.setRequest(requestId, { state: 'approved' });
    return { id: req.id, status: 'approved', requestId };
  }

  /** Whether a relayed answer may approve this request, from the runner's own list (never a flag from the server). */
  private relayOk(req: { id: string; version: string }): boolean {
    const entry = trustedEntry(req.id, req.version, this.d.list);
    const pinned = entry !== null && trustedFileFor(entry, this.d.platform, this.d.arch) !== null;
    return relayAllowed(this.d.level(), entry !== null, pinned);
  }

  /** A project uses a tool that is already there: the project is added to the tool's existing record. */
  noteUsed(id: string, version: string | undefined, projectId: string): boolean {
    return this.d.store.noteUsed(id, version, projectId, (this.d.now ?? (() => new Date().toISOString()))());
  }

  /**
   * An install the manager let through (a trusted tool, or an approved one) failed in the tool's own resolver: the
   * failure is recorded, so Settings > Tools shows the failed state. An approved request stays approved, so the next
   * check tries again without a new question.
   */
  noteFailed(id: string, detail: string, ctx: EnsureCtx, wanted?: string): void {
    const entry = trustedEntryFor(id, wanted, this.d.list);
    this.recordFailure(
      id,
      entry?.label,
      entry?.version ?? wanted ?? '',
      entry !== null,
      failureCode(detail),
      ctx,
    );
  }

  private recordFailure(
    id: string,
    label: string | undefined,
    version: string,
    onList: boolean,
    code: 'download_failed' | 'checksum_failed' | 'unsupported',
    ctx: EnsureCtx,
  ): void {
    this.d.store.noteFailed({
      requestId: randomUUID(),
      id,
      version,
      platform: trustedPlatform(this.d.platform, this.d.arch) ?? `${this.d.platform}-${this.d.arch}`,
      projectId: ctx.projectId,
      orgId: ctx.orgId,
      onList,
      ...(label ? { label } : {}),
      failure: { code },
      raisedAt: (this.d.now ?? (() => new Date().toISOString()))(),
    });
  }

  decline(requestId: string): ToolOutcome | null {
    const req = this.d.store.request(requestId);
    if (!req || req.state !== 'waiting') return null;
    this.d.store.setRequest(requestId, { state: 'declined' });
    return { id: req.id, status: 'declined', requestId };
  }

  /** The owner asks again for a declined tool: the old decline is forgotten, the next check raises a fresh request. */
  retry(id: string, projectId: string): boolean {
    return this.d.store.clearDeclined(id, projectId) > 0;
  }

  private async install(
    entry: TrustedTool,
    ctx: EnsureCtx,
    source: 'trusted' | 'approved',
    requestId: string | null,
  ): Promise<ToolOutcome> {
    const file = trustedFileFor(entry, this.d.platform, this.d.arch);
    if (!file) {
      const detail = trustedUnsupported(entry, this.d.platform, this.d.arch);
      if (requestId)
        this.d.store.setRequest(requestId, { state: 'failed', failure: { code: 'unsupported' } });
      else this.recordFailure(entry.id, entry.label, entry.version, true, 'unsupported', ctx);
      return { id: entry.id, status: 'failed', code: 'unsupported', detail };
    }
    if (requestId) this.d.store.setRequest(requestId, { state: 'installing' });
    const plan: UserInstallPlan = {
      archives: [
        {
          url: file.url,
          checksum: { algo: 'sha256', hex: file.sha256 },
          format: file.format,
          tool: entry.id,
          version: entry.version,
          ...(file.format === 'file' ? { fileName: Object.values(file.bins)[0] ?? entry.id } : {}),
          ...(file.strip ? { strip: true } : {}),
          bins: file.bins,
        },
      ],
    };
    const log = this.d.log ?? (() => {});
    const r = await this.d.installer.install(entry.id, async () => plan, {}, log);
    if (!r || !r.ok) {
      const detail = r?.detail ?? 'No user-space install on this platform.';
      const code = failureCode(detail);
      // A trusted install with no question has no request of its own: the failure gets a record, so it is reported.
      if (requestId) this.d.store.setRequest(requestId, { state: 'failed', failure: { code } });
      else this.recordFailure(entry.id, entry.label, entry.version, true, code, ctx);
      return { id: entry.id, status: 'failed', code, detail };
    }
    const now = (this.d.now ?? (() => new Date().toISOString()))();
    this.d.store.record(
      {
        id: entry.id,
        label: entry.label,
        version: entry.version,
        path: join(this.d.root, entry.id, entry.version),
        source,
      },
      ctx.projectId,
      now,
    );
    if (requestId) this.d.store.setRequest(requestId, { state: 'installed' });
    this.d.store.clearFailed(entry.id, ctx.projectId);
    return { id: entry.id, status: 'installed', version: entry.version };
  }
}
