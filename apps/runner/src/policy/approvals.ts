import {
  type ApprovalPasskeyPayload,
  type HeldItem,
  type LocalStep,
  type LocalStepKind,
  localCommandOk,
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
  HELD_TTL_MS,
  type HeldAction,
  type HeldRecord,
  type HeldStore,
  heldVersion,
  newGroupId,
  newHeldId,
} from './held.ts';
import { groupFor, groupKeyOf, groupsOf } from './held-groups.ts';
import { localCommand } from './local-command.ts';
import { checkPasskeyAssertion, newPasskeyChallenge } from './passkey.ts';
import { passkeyMayApprove } from './passkey-kinds.ts';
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
  refuse: (r: HeldRecord, reason: string) => void;
  log: Logger;
  now?: () => number;
  pollMs?: number;
  /**
   * easy-runner-setup: the CLI part of this runner's copy-paste commands (`localCli()`); absent: commands are not sent
   * (an older layout). The approvals page port, when it runs, is named in the log line.
   */
  cli?: string;
  windowPort?: () => number | undefined;
  /** Called on each poll (the runner sends its local install choice when it changed). */
  onTick?: () => void;
}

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
  command: string;
  args: string[];
  /** What the step is about, for `satisfied` (not part of the command). */
  match?: string[];
  shiftId?: string;
  at: number;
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
const requestKeyOf = (r: HeldRecord): string | undefined => {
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
          `held ${same.kind} ${same.id} still waits for your yes (the same request, a new shift)`,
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
    for (const e of groupAuditEntries(gid, state, shown.hash, view?.summary ?? '', out)) audit?.(e);
    this.deps.log.info(
      `group ${gid} ${state === 'approved' ? 'approved' : 'refused'} on the workstation (${out.length} steps)`,
    );
    void this.tick();
    return out;
  }

  /** The copy-paste command that approves a held item (null without a CLI part or outside the grammar). */
  commandFor(id: string): string | null {
    return this.deps.cli ? localCommand(this.deps.cli, 'approve', [id]) : null;
  }

  /** `held <kind> <id>: <summary>. To approve, run on this computer: <command> (or open Approvals ...)`. */
  holdLine(r: Pick<HeldRecord, 'kind' | 'id' | 'summary'>): string {
    const cmd = this.commandFor(r.id) ?? `guildwise-runner approve ${r.id}`;
    const port = this.deps.windowPort?.();
    return `held ${r.kind} ${r.id}: ${r.summary}. To approve, run on this computer: ${cmd}${port ? ` (or open Approvals on this computer: http://127.0.0.1:${port}/)` : ''}`;
  }

  /**
   * A local step the person must take on this machine (a DevOps grant, install scripts, setup, a passkey, ...). Kept in
   * memory, replaced by key, sent with `approvals.held`, and logged once with its command. Returns the command or null.
   */
  needStep(step: {
    key: string;
    kind: LocalStepKind;
    summary: string;
    verb: string;
    args?: string[];
    match?: string[];
    shiftId?: string;
  }): string | null {
    if (!this.deps.cli) return null;
    const command = localCommand(this.deps.cli, step.verb, step.args ?? []);
    if (!command) return null;
    const prev = this.steps.get(step.key);
    this.steps.set(step.key, {
      key: step.key,
      kind: step.kind,
      summary: step.summary.slice(0, 300),
      command,
      args: [...(step.args ?? [])],
      ...(step.match ? { match: [...step.match] } : {}),
      ...(step.shiftId ? { shiftId: step.shiftId } : {}),
      at: this.now(),
    });
    while (this.steps.size > MAX_STEPS) this.steps.delete(this.steps.keys().next().value as string);
    if (!prev || prev.command !== command)
      this.deps.log.info(`waiting on this computer: ${step.summary}. Run on this computer: ${command}`);
    this.publish();
    return command;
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

  /** Drops held items the server withdrew (a stopped shift, a cancelled command). */
  withdraw(match: (r: HeldRecord) => boolean, why: string): void {
    for (const r of this.list())
      if (r.state === 'held' && match(r)) {
        this.deps.held.remove(r.id);
        this.deps.log.info(`held ${r.kind} ${r.id} withdrawn: ${why}`);
      }
    this.publish();
  }

  /** The server relays a passkey assertion for a held item (R22). Anything that does not check out stays held. */
  async onPasskeyAssertion(a: ApprovalPasskeyPayload): Promise<{ ok: boolean; reason?: string }> {
    if (GROUP_ID.test(a.itemId)) return { ok: false, reason: 'a group is approved on this computer' };
    const r = this.deps.held.get(a.itemId);
    if (!r || r.pairing !== this.deps.pairing || r.state !== 'held')
      return { ok: false, reason: 'no such held item' };
    // like `guildwise-runner approve`: nothing is approved before a local `setup` (round-1 should-fix 3)
    if (setupPending(this.deps.policy.get())) {
      this.deps.log.warn(`passkey approval of ${r.kind} ${r.id} refused: ${SETUP_PENDING_NOTE}`);
      return { ok: false, reason: SETUP_PENDING_NOTE };
    }
    const check = checkPasskeyAssertion({
      assertion: a,
      item: r,
      trusted: this.deps.policy.get().passkeys,
      signCounts: this.deps.passkeys.signCounts(),
      now: this.now(),
    });
    if (!check.ok) {
      this.deps.log.warn(`passkey approval of ${r.kind} ${r.id} refused: ${check.reason}`);
      return { ok: false, reason: check.reason };
    }
    this.deps.passkeys.noteSignCount(check.credentialId, check.signCount);
    this.deps.held.put({
      ...r,
      ...(r.passkey ? { passkey: { ...r.passkey, usedNonce: true } } : {}),
      state: 'approved',
      decidedAt: new Date(this.now()).toISOString(),
      decidedBy: 'passkey',
    });
    this.deps.log.info(`held ${r.kind} ${r.id} approved with passkey ${check.credentialId.slice(0, 12)}...`);
    await this.tick();
    return { ok: true };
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
    this.deps.passkeys.addOffer(o, this.deps.pairing, this.deps.serverOrigin, new Date(this.now()));
    this.deps.log.info(
      `passkey "${o.name}" offered by the server: it is NOT trusted until \`guildwise-runner passkey trust\` on this machine`,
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
        this.deps.refuse(r, 'denied on the workstation');
        this.deps.log.info(`held ${r.kind} ${r.id} denied on the workstation`);
      } else if (r.state === 'held' && Date.parse(r.expiresAt) <= now) {
        this.deps.held.remove(r.id);
        this.deps.refuse(r, 'not approved on the workstation within 24 hours');
        this.deps.log.info(`held ${r.kind} ${r.id} expired`);
      } else if (r.state === 'approved') {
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

  /** Sends `approvals.held` when the list (or a passkey challenge) changed; `force` sends it anyway (after welcome). */
  publish(force = false): void {
    const policy = this.deps.policy.get();
    const credentialIds = policy.passkeys.map((p) => p.credentialId);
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
      items.push({
        id: g.id,
        kind: 'group',
        summary: g.summary,
        commandHash: g.hash,
        createdAt: g.createdAt,
        expiresAt: g.expiresAt,
        ...(command ? { command } : {}),
        ...(shiftIds[0] ? { shiftId: shiftIds[0] } : {}),
        group: {
          members: g.members.map((m) => ({ id: m.id, kind: m.kind, summary: m.summary })),
          actions: g.actions.map((a) => a.label),
          ranWithout: g.ranWithout,
          shiftIds,
        },
      });
    }
    for (const r of this.list()) {
      if (r.state !== 'held' || inGroup.has(r.id)) continue;
      let rec = r;
      if (passkeyMayApprove(r.kind) && credentialIds.length > 0) {
        // a fresh challenge (new nonce) when there is none or it has less than a minute left
        if (!r.passkey || r.passkey.usedNonce || Date.parse(r.passkey.expiresAt) - now < 60_000) {
          rec = { ...r, passkey: { ...newPasskeyChallenge(r.commandHash, now), usedNonce: false } };
          this.deps.held.put(rec);
        }
      }
      const command = this.commandFor(rec.id);
      const shiftId =
        rec.replay?.type === 'shift.start' ? (rec.replay.body as { shiftId?: string }).shiftId : undefined;
      items.push({
        id: rec.id,
        kind: rec.kind,
        ...(rec.commandId ? { commandId: rec.commandId } : {}),
        ...(command ? { command } : {}),
        ...(shiftId ? { shiftId } : {}),
        summary: rec.note ? `${rec.summary} (${rec.note})`.slice(0, 500) : rec.summary,
        commandHash: rec.commandHash,
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
        ...(rec.passkey && passkeyMayApprove(rec.kind) && credentialIds.length > 0
          ? {
              passkey: {
                challenge: rec.passkey.challenge,
                nonce: rec.passkey.nonce,
                expiresAt: rec.passkey.expiresAt,
                credentialIds,
              },
            }
          : {}),
      });
    }
    const steps: LocalStep[] = this.listSteps()
      .filter((st) => localCommandOk(st.command))
      .map((st) => ({
        key: st.key,
        kind: st.kind,
        summary: st.summary,
        command: st.command,
        ...(st.shiftId ? { shiftId: st.shiftId } : {}),
      }));
    const text = JSON.stringify([items, steps]);
    if (!force && text === this.lastSent) return;
    this.lastSent = text;
    try {
      this.deps.send('approvals.held', { items: items.slice(0, 200), ...(this.deps.cli ? { steps } : {}) });
    } catch (err) {
      this.deps.log.warn(`could not report held items: ${String(err)}`);
    }
  }
}
