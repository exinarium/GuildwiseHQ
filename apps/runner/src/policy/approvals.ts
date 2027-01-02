import {
  type ApprovalPasskeyPayload,
  CEILING_SECTION,
  ceilingPageUrl,
  HELD_DENIED_REASON,
  HELD_EXPIRED_REASON,
  type HeldItem,
  type LocalStep,
  type LocalStepKind,
  localCommandOk,
  PAGE_ONLY_STEP_KINDS,
  type PasskeyOfferPayload,
} from '@aom/shared';
import type { Logger } from '../log.ts';
import {
  type GateDecision,
  gateCommand,
  heldTarget,
  plainDetail,
  plainText,
  SETUP_PENDING_NOTE,
  setupPending,
} from './gate.ts';
import {
  capDetail,
  GROUP_ID,
  groupHash,
  HELD_TTL_MS,
  type HeldAction,
  type HeldRecord,
  type HeldStore,
  HeldVersionMismatch,
  heldVersion,
  newGroupId,
  newHeldId,
} from './held.ts';
import { groupFor, groupKeyOf, groupsOf } from './held-groups.ts';
import { cliHint, localCommand } from './local-command.ts';
import {
  CHANGED_AFTER_SHOWN,
  checkPasskeyAssertion,
  type HeldPasskey,
  newPasskeyChallenge,
} from './passkey.ts';
import { passkeyMayApproveGroup, passkeyMayApproveRecord } from './passkey-kinds.ts';
import type { PasskeyStore } from './passkey-store.ts';
import type { Policy } from './schema.ts';

/**
 * The runner side of local approvals (R18-S, R18-D, R22): holds what the gate says to hold, tells the server what is held
 * (`approvals.held`, the full list each time), and acts on the decisions the CLI writes (`guildwise-runner approve|deny`)
 * or on a passkey assertion the server relays for one of the two routine kinds. The server is told what is held so the
 * web can show "confirm on the workstation"; it can never approve.
 */

export interface ApprovalsDeps {
  /** The local policy (re-read on each use). */
  policy: { get(): Policy };
  held: HeldStore;
  passkeys: PasskeyStore;
  /** This pairing's data directory: the key that ties a held item to the runner that holds it. */
  pairing: string;
  serverOrigin: string;
  send: (type: 'approvals.held', payload: { items: HeldItem[]; steps?: LocalStep[] }) => void;
  /** A12.3: whether the local ceiling now covers a folder (the file system check, so injected); absent: never. */
  ceilingCovers?: (path: string, p: Policy) => boolean;
  /** Runs an approved item (replays the command or shift start it holds). */
  execute: (r: HeldRecord) => Promise<void>;
  /** Tells the server an item will not run (denied, expired, refused). */
  refuse: (r: HeldRecord, reason: string, opts?: { denied?: boolean }) => void;
  log: Logger;
  now?: () => number;
  pollMs?: number;
  /**
   * easy-runner-setup: the CLI part of this runner's copy-paste commands (`localCli()`); absent: commands are not sent
   * (an older layout). The approvals page port, when it runs, is named in the log line. A function is read each time:
   * the runner gives the short command only once the server accepts it (`SHORT_CLI_FEATURE`).
   */
  cli?: string | (() => string | null | undefined);
  windowPort?: () => number | undefined;
  /**
   * GWP-34: an approved item that must not run right now (a re-check session of its request is still ending). It stays
   * approved and runs on a later poll, so the owner's yes is never spent on a busy answer.
   */
  defer?: (r: HeldRecord) => boolean;
  /** Called on each poll (the runner sends its local install choice when it changed). */
  onTick?: () => void;
  /**
   * The server's workstation id of this pairing: bound into every passkey challenge, and a trusted passkey bound to
   * another workstation never approves here. Absent: no passkey approvals at all.
   */
  workstationId?: string;
  /** The local audit log, for decisions taken without the CLI or the page (a passkey). */
  audit?: (e: ApprovalAuditEntry & { device?: string }) => void;
}

/** What a yes on a single item covers: its S2 version over everything shown and run. */
export const requestHashOf = (r: HeldRecord): string => r.version ?? heldVersion(r);

/** A stored challenge still good to publish for this binding (else a new one is made). */
function challengeFresh(
  pk: HeldPasskey | undefined,
  b: { workstationId: string; requestHash: string; scope: 'item' | 'group'; group?: string },
  now: number,
): pk is HeldPasskey {
  return (
    !!pk &&
    pk.v === 2 &&
    !pk.usedNonce &&
    Date.parse(pk.expiresAt) - now >= 60_000 &&
    pk.workstationId === b.workstationId &&
    pk.requestHash === b.requestHash &&
    (pk.scope ?? 'item') === b.scope &&
    (b.scope === 'item' || pk.group === b.group)
  );
}

const samePasskey = (a: HeldPasskey | undefined, b: HeldPasskey | undefined): boolean =>
  !!a && !!b && a.challenge === b.challenge && a.nonce === b.nonce && a.expiresAt === b.expiresAt;

/** One line of the local audit log (written by the approvals page, the CLI and the runner). */
export interface ApprovalAuditEntry {
  action: string;
  target: string;
  after?: unknown;
}

/** A local step that is not a held item (a DevOps grant, install scripts, setup, ...), kept in memory with a TTL. */
export interface LocalStepRecord {
  key: string;
  kind: LocalStepKind;
  summary: string;
  /** What to paste on this machine; none for a page-only step (`devops.ceiling`, done on the approvals page). */
  command?: string;
  /** For a page-only step: where on this machine it is done (logged again when it changes). */
  hint?: string;
  args: string[];
  /** What the step is about, for `satisfied` (not part of the command). */
  match?: string[];
  shiftId?: string;
  at: number;
}

/**
 * Where the limit of DevOps on this computer is raised: the ceiling section of the local approvals page, with its address
 * when the page runs. Only that page changes it (no command does).
 */
export function ceilingStepHint(port: number | null | undefined): string {
  const url = ceilingPageUrl(port);
  return url
    ? `Raise the limit in ${CEILING_SECTION}: ${url}`
    : `Raise the limit in ${CEILING_SECTION} (open the approvals page on this computer).`;
}

/** A step is satisfied (and dropped) once the policy holds what its command would grant. */
function satisfied(
  s: LocalStepRecord,
  p: Policy,
  pendingSetup: boolean,
  ceilingCovers?: (path: string, p: Policy) => boolean,
): boolean {
  switch (s.kind) {
    // A12.3: the owner raised the ceiling: Docker is allowed, or the folder is inside the allowed roots
    case 'devops.ceiling':
      if (s.match?.[0] === 'docker') return p.ceiling.docker === true;
      if (s.match?.[0] === 'folder' && s.match[1]) return ceilingCovers?.(s.match[1], p) === true;
      return false;
    case 'devops.grant':
      return !!s.args[0] && p.devops.agents[s.args[0]] === s.args[2];
    case 'setup':
      return !pendingSetup;
    case 'passkey.trust':
      return p.passkeys.some((k) => k.credentialId.startsWith(s.args[0] ?? '\u0000'));
    case 'formatter.pin':
      return p.formatterPins.includes(s.args[0] ?? '');
    case 'toolchain.approve':
      return p.toolchainPins.includes(s.args[0] ?? '');
    default:
      return false;
  }
}

/** Steps are dropped when satisfied, or after 24 hours. */
export const LOCAL_STEP_TTL_MS = 24 * 3600_000;
const MAX_STEPS = 100;

export interface HoldInput {
  decision: Extract<GateDecision, { action: 'hold' }>;
  commandId?: string;
  replay: HeldRecord['replay'];
  /**
   * UAT 1.10.0 finding 3: one held item per DevOps request (`devops:<requestId>`). A new shift of a request already held
   * updates that item's replay (same id, no new log line or Desk item) instead of holding a second one.
   */
  requestKey?: string;
  /** The exact actions a yes on this item approves (shown and hashed). */
  actions?: HeldAction[];
  /** Steps that run (or ran) without a yes, shown with it. */
  ranWithout?: string[];
}

/** The project of a held `env.ensure` command (null for anything else). */
const envProjectOf = (r: Pick<HeldRecord, 'kind' | 'replay'>): string | null => {
  const k = groupKeyOf(r);
  return k?.startsWith('env:') && r.replay.type === 'command' ? k.slice(4) : null;
};

/**
 * The audit lines of a group decision: one for the group, and one per member with the group, its hash and every action
 * by hash and label, so each action stays recorded on its own.
 */
export function groupAuditEntries(
  gid: string,
  state: 'approved' | 'denied',
  hash: string | undefined,
  summary: string,
  members: readonly HeldRecord[],
): ApprovalAuditEntry[] {
  const verb = state === 'approved' ? 'approve' : 'deny';
  return [
    { action: `group.${verb}`, target: gid, after: { hash, members: members.map((m) => m.id), summary } },
    ...members.map((m) => ({
      action: `held.${verb}`,
      target: `${m.kind} ${m.id}`,
      after: {
        group: gid,
        groupHash: hash,
        actions: (m.actions ?? []).map((a) => ({ hash: a.hash, label: a.label })),
      },
    })),
  ];
}

/** The DevOps request a held shift start belongs to. */
export const requestKeyOf = (r: HeldRecord): string | undefined => {
  if (r.replay?.type !== 'shift.start') return undefined;
  const id = (r.replay.body as { devops?: { requestId?: unknown } } | null)?.devops?.requestId;
  return typeof id === 'string' ? `devops:${id}` : undefined;
};

export class Approvals {
  private timer?: NodeJS.Timeout;
  private lastSent = '';
  private running = new Set<string>();
  private readonly now: () => number;
  private steps = new Map<string, LocalStepRecord>();

  constructor(private readonly deps: ApprovalsDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.refreshSummaries();
    const t = setInterval(() => void this.tick(), this.deps.pollMs ?? 2000);
    t.unref?.();
    this.timer = t;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  list(): HeldRecord[] {
    return this.deps.held.list(this.deps.pairing);
  }

  /**
   * UAT 1.10.0 finding 1: a held item keeps the one-line summary it was written with, and held items survive a reinstall
   * (`<policy dir>/held/`). An item held by an older runner ("vault.configure for " with an empty target) was shown that
   * way on the log, the approvals page and the Desk forever, and a repeat of its command returned it unchanged. At start
   * every command item is summarised again by this runner's gate, so every item names its target.
   */
  refreshSummaries(): void {
    let changed = false;
    for (const r of this.list()) {
      if (r.state !== 'held' || r.replay?.type !== 'command') continue;
      const raw = this.summaryOf(r);
      const summary = raw === null ? null : plainText(raw);
      if (summary && summary !== r.summary) {
        this.deps.held.update(r.id, (cur) => ({ ...cur, summary: summary.slice(0, 500) }));
        this.deps.log.info(`held ${r.kind} ${r.id} now reads: ${summary}`);
        changed = true;
      }
    }
    if (changed) this.publish(true);
  }

  /** The summary this runner's gate gives a held command item (null when it cannot say). */
  private summaryOf(r: HeldRecord): string | null {
    const b = r.replay.body as { command?: unknown; payload?: unknown } | null;
    if (!b || typeof b.command !== 'string' || !b.payload || typeof b.payload !== 'object') return null;
    const payload = b.payload as Record<string, unknown>;
    try {
      const d = gateCommand(this.deps.policy.get(), b.command, payload);
      if (d.action === 'hold') return d.summary;
    } catch {
      // a payload this runner cannot read keeps its summary unless that one names nothing
    }
    return /\bfor\s*$|\bfor {2}/.test(r.summary)
      ? `${b.command} for ${heldTarget(b.command, payload)}`
      : null;
  }

  /** Holds an item (a repeat of a command already held is not added twice). Returns the record. */
  hold(input: HoldInput): HeldRecord {
    const d = input.decision;
    if (input.commandId) {
      const dup = this.list().find((r) => r.commandId === input.commandId);
      if (dup) {
        if (dup.state !== 'held' || dup.summary === plainText(d.summary).slice(0, 500)) return dup;
        // the same command again: the item reads as this runner says it (never the text of an older runner)
        const fresh =
          this.deps.held.update(dup.id, (cur) => ({
            ...cur,
            summary: plainText(d.summary).slice(0, 500),
            detail: capDetail(plainDetail(d.detail)),
          })) ?? dup;
        this.deps.log.info(this.holdLine(fresh));
        this.publish(true);
        return fresh;
      }
    }
    if (input.requestKey) {
      const same = this.list().find((r) => r.state === 'held' && requestKeyOf(r) === input.requestKey);
      if (same) {
        // REVIEW S2: the item reads as the shift it will now run (its request text and access), not as the older one
        // S2: under the item's lock, with a new version, so a decision made on the older text cannot approve this one
        const next =
          this.deps.held.update(same.id, (cur) => ({
            ...cur,
            replay: input.replay,
            commandHash: d.commandHash,
            summary: plainText(d.summary).slice(0, 500),
            detail: capDetail(plainDetail(d.detail)),
          })) ?? same;
        this.deps.log.info(
          `held ${same.kind} ${same.id} still waits for your yes (the same request, a new shift).${this.cancelHint(same.kind, same.id)}`,
        );
        this.publish(true);
        return next;
      }
    }
    // vault.configure is the full set (replace semantics): a newer one makes every older held one obsolete
    if (d.kind === 'vault.configure')
      for (const r of this.list())
        if (r.state === 'held' && r.kind === 'vault.configure') {
          this.deps.held.remove(r.id);
          this.deps.log.info(`held ${r.kind} ${r.id} replaced by a newer vault set-up from the server`);
        }
    // a newer check of a project replaces the older held one: env.ensure means "prepare project P now"
    const project = envProjectOf({ kind: d.kind, replay: input.replay });
    if (project)
      for (const old of this.list())
        if (old.state === 'held' && envProjectOf(old) === project) {
          this.deps.held.remove(old.id);
          this.deps.refuse(old, 'replaced by a newer check of the same project');
          this.deps.log.info(`held ${old.kind} ${old.id} replaced by a newer check (same project)`);
        }
    const key = groupKeyOf({ kind: d.kind, replay: input.replay });
    const open = key ? this.list() : [];
    const joined = key
      ? (groupFor({ kind: d.kind, replay: input.replay }, open) ?? { id: newGroupId(), key })
      : null;
    const at = this.now();
    const r: HeldRecord = {
      id: newHeldId(),
      kind: d.kind,
      pairing: this.deps.pairing,
      ...(input.commandId ? { commandId: input.commandId } : {}),
      summary: plainText(d.summary).slice(0, 500),
      detail: capDetail(plainDetail(d.detail)),
      commandHash: d.commandHash,
      createdAt: new Date(at).toISOString(),
      expiresAt: new Date(at + HELD_TTL_MS).toISOString(),
      replay: input.replay,
      ...(d.pin ? { pin: d.pin } : {}),
      ...(d.note ? { note: d.note } : {}),
      ...(input.actions?.length ? { actions: input.actions.slice(0, 50) } : {}),
      ...(input.ranWithout?.length ? { ranWithout: input.ranWithout.slice(0, 20) } : {}),
      ...(joined ? { group: joined } : {}),
      state: 'held',
    };
    r.version = heldVersion(r);
    this.deps.held.put(r);
    const g = joined
      ? groupsOf(this.list(), this.deps.pairing).groups.find((x) => x.id === joined.id)
      : undefined;
    this.deps.log.info(
      g
        ? `${this.holdLine(r)}. It waits in group ${g.id}: ${this.holdLine({ kind: 'group', id: g.id, summary: `${g.summary} (${g.members.length} steps)` })}`
        : this.holdLine(r),
    );
    this.publish(true);
    return r;
  }

  /**
   * One decision on a whole group, as shown (`HeldStore.decideGroup`), with the audit lines when a writer is given.
   * Refused before setup, like a single decision.
   */
  decideGroup(
    gid: string,
    state: 'approved' | 'denied',
    by: 'local' | 'passkey',
    shown: { hash?: string; members: ReadonlyArray<{ id: string; version?: string }> },
    audit?: (e: ApprovalAuditEntry) => void,
  ): HeldRecord[] {
    if (state === 'approved' && setupPending(this.deps.policy.get())) throw new Error(SETUP_PENDING_NOTE);
    const view = groupsOf(this.list(), this.deps.pairing).groups.find((g) => g.id === gid);
    const out = this.deps.held.decideGroup(gid, state, by, shown);
    const write = audit ?? this.deps.audit;
    for (const e of groupAuditEntries(gid, state, shown.hash, view?.summary ?? '', out))
      write?.(by === 'passkey' ? { ...e, device: 'passkey' } : e);
    this.deps.log.info(
      `group ${gid} ${state === 'approved' ? 'approved' : 'refused'} ${by === 'passkey' ? 'with a passkey' : 'on the workstation'} (${out.length} steps)`,
    );
    void this.tick();
    return out;
  }

  /** The CLI part of this runner's copy-paste commands, or null. */
  private get cli(): string | null {
    const c = this.deps.cli;
    return (typeof c === 'function' ? c() : c) || null;
  }

  /** The copy-paste command that approves a held item (null without a CLI part or outside the grammar). */
  commandFor(id: string): string | null {
    return localCommand(this.cli, 'approve', [id]);
  }

  /** `held <kind> <id>: <summary>. To approve, run on this computer: <command> (or open Approvals ...)`. */
  holdLine(r: Pick<HeldRecord, 'kind' | 'id' | 'summary'>): string {
    const cmd = this.commandFor(r.id) ?? cliHint(`approve ${r.id}`);
    const port = this.deps.windowPort?.();
    return `held ${r.kind} ${r.id}: ${r.summary}. To approve, run on this computer: ${cmd}${port ? ` (or open Approvals on this computer: http://127.0.0.1:${port}/)` : ''}${this.cancelHint(r.kind, r.id)}`;
  }

  /** How to drop a held DevOps request that is not needed any more: the web Cancel button first, then the terminal. */
  private cancelHint(kind: string, id: string): string {
    if (kind !== 'devops.task' && kind !== 'devops.request') return '';
    const deny = localCommand(this.cli, 'deny', [id]);
    return ` Not needed any more? Press Cancel on the request in Guildwise (Desk, card or Computers page), or run on this computer: ${deny ?? cliHint(`deny ${id}`)}`;
  }

  /**
   * A local step the person must take on this machine (a DevOps grant, install scripts, setup, a passkey, ...). Kept in
   * memory, replaced by key, sent with `approvals.held`, and logged once with its command. Returns the command or null.
   * A page-only step (`devops.ceiling`) has no command (no verb): it is logged with the section of the approvals page
   * and its address, and returns null.
   */
  needStep(step: {
    key: string;
    kind: LocalStepKind;
    summary: string;
    verb?: string;
    args?: string[];
    match?: string[];
    shiftId?: string;
  }): string | null {
    const page = PAGE_ONLY_STEP_KINDS.has(step.kind);
    let command: string | undefined;
    if (!page) {
      if (!this.cli || !step.verb) return null;
      command = localCommand(this.cli, step.verb, step.args ?? []) ?? undefined;
      if (!command) return null;
    }
    const hint = !page
      ? undefined
      : step.kind === 'devops.ceiling'
        ? ceilingStepHint(this.deps.windowPort?.())
        : 'Nothing to run: check the folder on this computer.';
    const prev = this.steps.get(step.key);
    this.steps.set(step.key, {
      key: step.key,
      kind: step.kind,
      summary: step.summary.slice(0, 300),
      ...(command ? { command } : {}),
      ...(hint ? { hint } : {}),
      args: [...(step.args ?? [])],
      ...(step.match ? { match: [...step.match] } : {}),
      ...(step.shiftId ? { shiftId: step.shiftId } : {}),
      at: this.now(),
    });
    while (this.steps.size > MAX_STEPS) this.steps.delete(this.steps.keys().next().value as string);
    if (!prev || prev.command !== command || prev.hint !== hint)
      this.deps.log.info(
        `waiting on this computer: ${step.summary}. ${command ? `Run on this computer: ${command}` : hint}`,
      );
    this.publish();
    return command ?? null;
  }

  /** Drops a step once it is satisfied (the grant was given, setup ran, ...). */
  clearStep(match: string | ((s: LocalStepRecord) => boolean)): void {
    let changed = false;
    for (const s of [...this.steps.values()])
      if (typeof match === 'string' ? s.key === match : match(s))
        changed = this.steps.delete(s.key) || changed;
    if (changed) this.publish();
  }

  /** The open steps (expired ones are dropped). */
  listSteps(): LocalStepRecord[] {
    const now = this.now();
    const policy = this.deps.policy.get();
    const pending = setupPending(policy);
    for (const s of [...this.steps.values()])
      if (now - s.at > LOCAL_STEP_TTL_MS || satisfied(s, policy, pending, this.deps.ceilingCovers))
        this.steps.delete(s.key);
    return [...this.steps.values()];
  }

  /** Adds text to a held item's detail (what `approve` prints), while it is still held. */
  annotate(id: string, extra: string): void {
    this.deps.held.update(id, (r) =>
      r.state !== 'held' ? r : { ...r, detail: capDetail(plainDetail(`${r.detail}\n\n${extra}`)) },
    );
  }

  /** GWP-34: the held item of a DevOps request, if one waits here. */
  heldOfRequest(requestId: string): HeldRecord | undefined {
    return this.list().find((r) => r.state === 'held' && requestKeyOf(r) === `devops:${requestId}`);
  }

  /** GWP-34: a re-check of this held item started now (set BEFORE the session starts, so a crash never loops). */
  markRechecked(id: string, at: string): void {
    this.deps.held.update(id, (r) => (r.state !== 'held' ? r : { ...r, recheckedAt: at }));
  }

  /** Drops held items the server withdrew (a stopped shift, a cancelled command). */
  withdraw(match: (r: HeldRecord) => boolean, why: string): void {
    for (const r of this.list())
      if (r.state === 'held' && match(r)) {
        this.deps.held.remove(r.id);
        this.deps.log.info(`held ${r.kind} ${r.id} withdrawn: ${why}`);
      }
    this.publish();
  }

  /** Drops the held item(s) of one DevOps request (it was cancelled on the server). Returns how many were dropped. */
  withdrawRequest(requestId: string, why: string): number {
    let n = 0;
    this.withdraw((r) => {
      const hit = requestKeyOf(r) === `devops:${requestId}`;
      if (hit) n += 1;
      return hit;
    }, why);
    return n;
  }

  /**
   * The server relays a passkey assertion for a held item or group (R22, v2). The runner checks it against the CURRENT
   * workstation id and request hash and its own trusted passkeys, then decides with a compare-and-set that also spends
   * the challenge. Anything that does not check out stays held.
   */
  async onPasskeyAssertion(a: ApprovalPasskeyPayload): Promise<{ ok: boolean; reason?: string }> {
    if (GROUP_ID.test(a.itemId)) return this.onGroupAssertion(a);
    const r = this.deps.held.get(a.itemId);
    if (!r || r.pairing !== this.deps.pairing || r.state !== 'held')
      return { ok: false, reason: 'no such held item' };
    // like `guildwise-runner approve`: nothing is approved before a local `setup` (round-1 should-fix 3)
    if (setupPending(this.deps.policy.get())) {
      this.deps.log.warn(`passkey approval of ${r.kind} ${r.id} refused: ${SETUP_PENDING_NOTE}`);
      return { ok: false, reason: SETUP_PENDING_NOTE };
    }
    const workstationId = this.deps.workstationId;
    const requestHash = requestHashOf(r);
    const check = workstationId
      ? checkPasskeyAssertion({
          assertion: a,
          request: {
            itemId: r.id,
            kind: r.kind,
            eligible: passkeyMayApproveRecord(r),
            requestHash,
            workstationId,
            passkey: r.passkey,
          },
          trusted: this.deps.policy.get().passkeys,
          signCounts: this.deps.passkeys.signCounts(),
          now: this.now(),
        })
      : ({
          ok: false,
          reason:
            "the Guildwise app on this computer does not know the computer's id: approve it on the computer",
        } as const);
    if (!check.ok) return this.passkeyRefused(`${r.kind} ${r.id}`, check.reason);
    this.deps.passkeys.noteSignCount(check.credentialId, check.signCount);
    try {
      this.deps.held.decide(
        r.id,
        'approved',
        'passkey',
        r.passkey ? { passkey: { ...r.passkey, usedNonce: true } } : {},
        check.requestHash,
      );
    } catch (err) {
      // changed between the check and the write, or already decided or removed: never a second use
      return this.passkeyRefused(
        `${r.kind} ${r.id}`,
        err instanceof HeldVersionMismatch ? CHANGED_AFTER_SHOWN : 'no such held item',
      );
    }
    this.deps.audit?.({
      action: 'held.approve',
      device: 'passkey',
      target: `${r.kind} ${r.id}`,
      after: { credential: check.credentialId.slice(0, 12), requestHash: check.requestHash, workstationId },
    });
    this.deps.log.info(`held ${r.kind} ${r.id} approved with passkey ${check.credentialId.slice(0, 12)}...`);
    await this.tick();
    return { ok: true };
  }

  /** A group: the same challenge on every member, checked against the recomputed group hash, decided as one CAS. */
  private async onGroupAssertion(a: ApprovalPasskeyPayload): Promise<{ ok: boolean; reason?: string }> {
    const gid = a.itemId;
    const members = this.deps.held.group(gid, this.deps.pairing);
    if (members.length < 2) return { ok: false, reason: 'no such held item' };
    if (setupPending(this.deps.policy.get())) {
      this.deps.log.warn(`passkey approval of group ${gid} refused: ${SETUP_PENDING_NOTE}`);
      return { ok: false, reason: SETUP_PENDING_NOTE };
    }
    const workstationId = this.deps.workstationId;
    if (!workstationId)
      return this.passkeyRefused(
        `group ${gid}`,
        "the Guildwise app on this computer does not know the computer's id: approve it on the computer",
      );
    const first = members[0]?.passkey;
    const common =
      first &&
      first.scope === 'group' &&
      first.group === gid &&
      members.every((m) => samePasskey(m.passkey, first))
        ? first
        : undefined;
    const hash = groupHash(this.deps.pairing, gid, members);
    const check = checkPasskeyAssertion({
      assertion: a,
      request: {
        itemId: gid,
        kind: 'group',
        eligible: passkeyMayApproveGroup(members),
        requestHash: hash,
        workstationId,
        passkey: common,
      },
      trusted: this.deps.policy.get().passkeys,
      signCounts: this.deps.passkeys.signCounts(),
      now: this.now(),
    });
    if (!check.ok) return this.passkeyRefused(`group ${gid}`, check.reason);
    this.deps.passkeys.noteSignCount(check.credentialId, check.signCount);
    try {
      this.decideGroup(gid, 'approved', 'passkey', {
        hash,
        members: members.map((m) => ({ id: m.id, version: requestHashOf(m) })),
      });
    } catch (err) {
      return this.passkeyRefused(
        `group ${gid}`,
        err instanceof HeldVersionMismatch
          ? CHANGED_AFTER_SHOWN
          : String(err instanceof Error ? err.message : err),
      );
    }
    return { ok: true };
  }

  private passkeyRefused(target: string, reason: string): { ok: false; reason: string } {
    this.deps.log.warn(`passkey approval of ${target} refused: ${reason}`);
    this.deps.audit?.({ action: 'passkey.refused', device: 'passkey', target, after: { reason } });
    return { ok: false, reason };
  }

  /**
   * The server relays a refusal from the web (A24). It can only refuse: the item becomes `denied` and the next tick
   * refuses and drops it. Approving stays a local or passkey decision.
   */
  async onRemoteDeny(itemId: string): Promise<{ ok: boolean; reason?: string }> {
    if (GROUP_ID.test(itemId)) {
      const members = this.deps.held.group(itemId, this.deps.pairing);
      if (members.length === 0) return { ok: false, reason: 'no such held item' };
      for (const m of members)
        this.deps.held.put({
          ...m,
          state: 'denied',
          decidedAt: new Date(this.now()).toISOString(),
          decidedBy: 'web',
        });
      this.deps.log.info(`group ${itemId} refused from the web (${members.length} steps)`);
      await this.tick();
      return { ok: true };
    }
    const r = this.deps.held.get(itemId);
    if (!r || r.pairing !== this.deps.pairing || r.state !== 'held')
      return { ok: false, reason: 'no such held item' };
    this.deps.held.put({
      ...r,
      state: 'denied',
      decidedAt: new Date(this.now()).toISOString(),
      decidedBy: 'web',
    });
    this.deps.log.info(`held ${r.kind} ${r.id} refused from the web`);
    await this.tick();
    return { ok: true };
  }

  onPasskeyOffer(o: PasskeyOfferPayload): void {
    this.deps.passkeys.addOffer(
      o,
      this.deps.pairing,
      this.deps.serverOrigin,
      new Date(this.now()),
      this.deps.workstationId,
    );
    this.deps.log.info(
      `passkey "${o.name}" offered by the server: it is NOT trusted until \`${cliHint('passkey trust')}\` on this machine`,
    );
  }

  onPasskeyWithdraw(credentialId: string): void {
    this.deps.passkeys.removeOffer(credentialId);
  }

  /** One pass: run what was approved, refuse what was denied or expired, publish the list when it changed. */
  async tick(): Promise<void> {
    try {
      this.deps.onTick?.();
    } catch {
      // advisory
    }
    const now = this.now();
    for (const r of this.list()) {
      if (this.running.has(r.id)) continue;
      if (r.state === 'denied') {
        this.deps.held.remove(r.id);
        this.deps.refuse(r, HELD_DENIED_REASON, { denied: true });
        this.deps.log.info(`held ${r.kind} ${r.id} denied on the workstation`);
      } else if (r.state === 'held' && Date.parse(r.expiresAt) <= now) {
        this.deps.held.remove(r.id);
        this.deps.refuse(r, HELD_EXPIRED_REASON);
        this.deps.log.info(`held ${r.kind} ${r.id} expired`);
      } else if (r.state === 'approved') {
        if (this.deps.defer?.(r)) continue;
        this.running.add(r.id);
        this.deps.held.remove(r.id);
        this.deps.log.info(
          `running ${r.kind} ${r.id}${r.group && r.groupHash ? ` (group ${r.group.id})` : ''}, approved ${r.decidedBy === 'passkey' ? 'with a passkey' : 'on the workstation'}`,
        );
        if (r.kind === 'env.ensure' || r.actions?.length)
          for (const a of r.actions ?? [])
            this.deps.log.info(`  approved step: ${a.label} [${a.hash.slice(0, 12)}]`);
        try {
          await this.deps.execute(r);
        } catch (err) {
          this.deps.log.error(`approved ${r.kind} ${r.id} failed: ${String(err)}`);
        } finally {
          this.running.delete(r.id);
        }
      }
    }
    this.publish();
  }

  /** The ids of the DevOps shift starts held for a yes (`hello.heldShifts`): the server keeps them open on reconnect. */
  heldShiftIds(): string[] {
    const ids: string[] = [];
    for (const r of this.list()) {
      if (r.state !== 'held' || r.replay?.type !== 'shift.start') continue;
      const body = r.replay.body as { shiftId?: unknown; kind?: unknown } | null;
      if (body?.kind === 'devops' && typeof body.shiftId === 'string') ids.push(body.shiftId);
    }
    return ids;
  }

  /**
   * The common passkey challenge of an eligible group: the same object on every member, reissued to all of them when any
   * member lacks it or it is stale. Undefined when the group is not passkey-approvable.
   */
  private groupChallenge(
    g: { id: string; hash: string; members: HeldRecord[] },
    workstationId: string,
    now: number,
  ): HeldPasskey | undefined {
    if (!passkeyMayApproveGroup(g.members)) return undefined;
    const b = { workstationId, requestHash: g.hash, scope: 'group' as const, group: g.id };
    const first = g.members[0]?.passkey;
    if (challengeFresh(first, b, now) && g.members.every((m) => samePasskey(m.passkey, first))) return first;
    const passkey: HeldPasskey = {
      ...newPasskeyChallenge({ workstationId, itemId: g.id, kind: 'group', requestHash: g.hash }, now),
      usedNonce: false,
      scope: 'group',
      group: g.id,
    };
    for (const m of g.members) this.deps.held.update(m.id, (x) => ({ ...x, passkey }));
    return passkey;
  }

  /** Sends `approvals.held` when the list (or a passkey challenge) changed; `force` sends it anyway (after welcome). */
  publish(force = false): void {
    const policy = this.deps.policy.get();
    const workstationId = this.deps.workstationId;
    // only passkeys that may approve here: bound to this workstation, or trusted before binding existed
    const credentialIds = workstationId
      ? policy.passkeys
          .filter((p) => p.workstationId === undefined || p.workstationId === workstationId)
          .map((p) => p.credentialId)
      : [];
    const now = this.now();
    const items: HeldItem[] = [];
    const { groups } = groupsOf(this.list(), this.deps.pairing);
    const inGroup = new Set(groups.flatMap((g) => g.members.map((m) => m.id)));
    for (const g of groups) {
      const command = this.commandFor(g.id);
      const shiftIds = g.members
        .map((m) =>
          m.replay?.type === 'shift.start' ? (m.replay.body as { shiftId?: unknown }).shiftId : undefined,
        )
        .filter((x): x is string => typeof x === 'string');
      const pk =
        workstationId && credentialIds.length > 0 ? this.groupChallenge(g, workstationId, now) : undefined;
      items.push({
        id: g.id,
        kind: 'group',
        summary: g.summary,
        commandHash: g.hash,
        requestHash: g.hash,
        ...(pk
          ? {
              passkey: {
                v: 2 as const,
                challenge: pk.challenge,
                nonce: pk.nonce,
                expiresAt: pk.expiresAt,
                credentialIds,
              },
            }
          : {}),
        createdAt: g.createdAt,
        expiresAt: g.expiresAt,
        ...(command ? { command } : {}),
        ...(shiftIds[0] ? { shiftId: shiftIds[0] } : {}),
        group: {
          members: g.members.map((m) => {
            const requestId = requestKeyOf(m)?.slice('devops:'.length);
            return {
              id: m.id,
              kind: m.kind,
              summary: m.summary,
              ...(m.commandId ? { commandId: m.commandId } : {}),
              ...(requestId ? { requestId } : {}),
            };
          }),
          actions: g.actions.map((a) => a.label),
          ranWithout: g.ranWithout,
          shiftIds,
        },
      });
    }
    for (const r of this.list()) {
      if (r.state !== 'held' || inGroup.has(r.id)) continue;
      let rec = r;
      const eligible = !!workstationId && credentialIds.length > 0 && passkeyMayApproveRecord(r);
      if (eligible && workstationId) {
        const requestHash = requestHashOf(r);
        // a fresh challenge (new nonce) when there is none, it is used, has less than a minute left, or was made for
        // another workstation or another version of the request
        if (!challengeFresh(r.passkey, { workstationId, requestHash, scope: 'item' }, now)) {
          const passkey = {
            ...newPasskeyChallenge({ workstationId, itemId: r.id, kind: r.kind, requestHash }, now),
            usedNonce: false,
            scope: 'item' as const,
          };
          rec = this.deps.held.update(r.id, (x) => ({ ...x, passkey })) ?? rec;
        }
      }
      const command = this.commandFor(rec.id);
      const shiftId =
        rec.replay?.type === 'shift.start' ? (rec.replay.body as { shiftId?: string }).shiftId : undefined;
      const requestId = requestKeyOf(rec)?.slice('devops:'.length);
      items.push({
        id: rec.id,
        kind: rec.kind,
        ...(rec.commandId ? { commandId: rec.commandId } : {}),
        ...(command ? { command } : {}),
        ...(shiftId ? { shiftId } : {}),
        ...(requestId ? { requestId } : {}),
        summary: rec.note ? `${rec.summary} (${rec.note})`.slice(0, 500) : rec.summary,
        commandHash: rec.commandHash,
        requestHash: requestHashOf(rec),
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
        ...(eligible ? { detail: capDetail(rec.detail, 8000) } : {}),
        ...(rec.passkey?.v === 2 && eligible
          ? {
              passkey: {
                v: 2 as const,
                challenge: rec.passkey.challenge,
                nonce: rec.passkey.nonce,
                expiresAt: rec.passkey.expiresAt,
                credentialIds,
              },
            }
          : {}),
      });
    }
    // a page-only step (the ceiling) is sent without a command; any other step only with a valid one
    const steps: LocalStep[] = this.listSteps()
      .filter((st) => PAGE_ONLY_STEP_KINDS.has(st.kind) || localCommandOk(st.command ?? ''))
      .map((st) => ({
        key: st.key,
        kind: st.kind,
        summary: st.summary,
        ...(st.command && !PAGE_ONLY_STEP_KINDS.has(st.kind) ? { command: st.command } : {}),
        ...(st.shiftId ? { shiftId: st.shiftId } : {}),
      }));
    const text = JSON.stringify([items, steps]);
    if (!force && text === this.lastSent) return;
    this.lastSent = text;
    try {
      this.deps.send('approvals.held', {
        items: items.slice(0, 200),
        ...(this.cli || steps.length ? { steps } : {}),
      });
    } catch (err) {
      this.deps.log.warn(`could not report held items: ${String(err)}`);
    }
  }
}
