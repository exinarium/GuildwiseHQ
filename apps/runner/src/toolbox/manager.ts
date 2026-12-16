import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Platform } from '../toolchain/types.ts';
import type { UserInstaller, UserInstallPlan } from '../toolchain/user-install.ts';
import type { InstalledStore } from './installed.ts';
import {
  type TrustedTool,
  trustedEntry,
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
  version?: string;
  why?: string;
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
 * pinned file for this platform (any computer level), or for another tool on a Balanced computer; an off-list tool on a
 * Strict computer needs the passkey or a local yes. Kept in one place so it is easy to change.
 */
export function relayAllowed(level: ComputerLevel, onList: boolean): boolean {
  return onList || level === 'balanced';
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
    const entry = trustedEntry(need.id, need.version, this.d.list);
    const version = entry?.version ?? need.version ?? '';
    const onList = entry !== null;
    const now = (this.d.now ?? (() => new Date().toISOString()))();
    const have = version ? this.d.store.find(need.id, version) : undefined;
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
      // An off-list tool has no pinned file: it can only be asked for, never installed by the manager.
      return decision === 'ask'
        ? this.ask(need, ctx, need.id, version, 0, false, level)
        : this.notAllowed(need.id);
    }
    if (!trustedFileFor(entry, this.d.platform, this.d.arch)) {
      return {
        id: need.id,
        status: 'failed',
        code: 'unsupported',
        detail: trustedUnsupported(entry, this.d.platform, this.d.arch),
      };
    }
    if (decision === 'ask') {
      const file = trustedFileFor(entry, this.d.platform, this.d.arch);
      return this.ask(need, ctx, entry.label, entry.version, file?.sizeBytes ?? 0, true, level);
    }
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
      needsPasskey: !relayAllowed(level, onList),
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
    if (!entry) {
      this.d.store.setRequest(requestId, { state: 'failed', failure: { code: 'not_allowed' } });
      return this.notAllowed(req.id);
    }
    if (via === 'relay' && !relayAllowed(this.d.level(), req.onList)) {
      return { id: req.id, status: 'failed', code: 'not_allowed', detail: 'This answer needs your passkey.' };
    }
    return this.install(
      entry,
      { projectId: req.projectId, orgId: req.orgId, policy: 'ask' },
      'approved',
      requestId,
    );
  }

  decline(requestId: string): ToolOutcome | null {
    const req = this.d.store.request(requestId);
    if (!req || req.state !== 'waiting') return null;
    this.d.store.setRequest(requestId, { state: 'declined' });
    return { id: req.id, status: 'declined', requestId };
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
      if (requestId) this.d.store.setRequest(requestId, { state: 'failed', failure: { code } });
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
    return { id: entry.id, status: 'installed', version: entry.version };
  }
}
