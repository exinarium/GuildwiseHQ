import {
  type BrokenRepoReport,
  type DiskStatusPayload,
  type HeldItem,
  type HelloLocal,
  type LocalStep,
  makeEnvelope,
  type RepoReport,
  type ServerToRunner,
  type ShiftLimitSource,
} from '@aom/shared';
import type { WebSocket } from 'ws';

export interface RunnerConn {
  socket: WebSocket;
  workstationId: string;
  userId: string;
  connectedAt: Date;
  helloAt: Date | null;
  /** True once the post-reconnect reconciliation ran (docs/ARCHITECTURE.md section 11.2). */
  reconciled: boolean;
  helloShiftIds: string[];
  /** DevOps shifts the runner holds for a local yes (`hello.heldShifts`): it knows them, so they are not ended as lost. */
  helloHeldShiftIds?: string[];
  /** Chats (CEO owner and order turns) the runner reported as running in `hello`. */
  helloChatIds?: string[];
  lastRepos: RepoReport[];
  /** Clones where git fails, as last reported (never holders; A25b). */
  lastBrokenRepos: BrokenRepoReport[];
  /** shiftId -> consecutive heartbeats that did not report it. */
  missing: Map<string, number>;
  stopSentAt: Map<string, number>;
  /**
   * Shifts this workstation takes at once (backlog #76): the owner's setting, else the runner's `maxConcurrentShifts`,
   * capped by the platform. `UNLIMITED_SHIFTS` is no limit at all.
   */
  maxShifts: number;
  /** The runner's own configured `maxConcurrentShifts` from `hello` (the fallback when the owner set none). */
  reportedMaxShifts?: number;
  /** Where `maxShifts` comes from (workstation setting, platform cap or runner config). */
  limitSource?: ShiftLimitSource;
  /** When `maxShifts` last changed (hello, `setShiftLimit`): a heartbeat older than this has not applied it yet. */
  limitChangedAt?: Date;
  /** What the runner reports it enforces (heartbeat `load.maxShifts`, `shift-limit:2`; in memory only). */
  enforcedMaxShifts?: number;
  enforcedSource?: ShiftLimitSource;
  enforcedAt?: Date;
  /**
   * Shift ids the last heartbeat listed (`activeShifts`; in memory only): a shift the server already ended can still
   * hold a slot while the runner cleans it up, so the dispatcher counts it until a heartbeat no longer lists it.
   */
  reportedShifts?: string[];
  reportedAt?: Date;
  /**
   * Last sign of life from this socket after its `hello` (epoch ms of `ctx.clock`; in memory only): any frame read from
   * it or a WebSocket pong. Set when the frame is read, before its handler runs, so the reaper sees frames still waiting
   * in the chain.
   */
  aliveAt?: number;
  /** When this connection last wrote `workstations.last_seen_at` (epoch ms; in memory only). */
  seenWrittenAt?: number;
  /**
   * The runner just answered `busy` with its capacity (epoch ms; in memory only): the dispatcher treats the workstation
   * as full until a heartbeat shows a free slot, or until this time.
   */
  busyUntil?: number;
  /** The last `disk.status` (`disk-guard:1`; in memory only). Absent: an older runner or no report yet (unknown, not low). */
  disk?: DiskStatusPayload & { receivedAt: Date };
  /** The runner announced `shift-limit:2` in `hello` (it reports the limit it enforces). */
  reportsShiftLimit?: boolean;
  /** The runner announced `reject-limit:1`: it names every limit refusal (`atLimit`). */
  namesRejectLimits?: boolean;
  /** The runner announced `devops-state:1` in `hello`: it pushes `devops.state`, so a park resumes without a probe. */
  pushesDevopsState?: boolean;
  /**
   * The runner can prepare toolchains, check rights and keep a sudo password (it announced a `sudoKey` in `hello`).
   * An older runner answers those commands with an error, and holding its cards back for that would be wrong.
   */
  setupCapable?: boolean;
  /**
   * 1.10.0 (R18-S): the runner keeps its grants and approvals locally (it reported `setupPending`, `startupRefused` or
   * `approvals.held`): DevOps, sudo and approval changes made on the web wait for a yes on the workstation.
   */
  localPolicy?: boolean;
  /** No local `guildwise-runner setup` yet: unsandboxed steps are held ("setup pending", R20). */
  setupPending?: boolean;
  /** The runner refused to start and connected only to say why (R21); it runs nothing. */
  startupRefused?: string;
  /** A24: the runner executes `approval.deny` (announced in `hello.capabilities`). */
  relaysHeldDeny?: boolean;
  /** A24: reports of held items are applied one after the other (the chain's tail). */
  heldSync?: Promise<unknown>;
  /** What the runner holds until a local approval (`approvals.held`, the latest full list; in memory only). */
  heldItems?: HeldItem[];
  /** easy-runner-setup: local steps waiting on the machine (`approvals.held` `steps`), and `hello.local`. */
  localSteps?: LocalStep[];
  /** The runner sent `steps` on this connection (until then `localSteps` is only the hello reset). */
  localStepsReported?: boolean;
  /** Local step notice syncs of this connection run one after the other (the chain's tail). */
  localStepSync?: Promise<unknown>;
  local?: HelloLocal;
}

/** Live runner sockets by workstation. A second connection supersedes the first. */
export class RunnerRegistry {
  private conns = new Map<string, RunnerConn>();

  get(workstationId: string): RunnerConn | undefined {
    return this.conns.get(workstationId);
  }

  set(conn: RunnerConn): RunnerConn | undefined {
    const old = this.conns.get(conn.workstationId);
    this.conns.set(conn.workstationId, conn);
    return old;
  }

  /** Removes `conn` only if it is still the registered one. */
  remove(conn: RunnerConn): boolean {
    if (this.conns.get(conn.workstationId) !== conn) return false;
    this.conns.delete(conn.workstationId);
    return true;
  }

  all(): RunnerConn[] {
    return [...this.conns.values()];
  }

  isOnline(workstationId: string): boolean {
    const c = this.conns.get(workstationId);
    return !!c && c.socket.readyState === 1;
  }

  /** Sends one envelope; false if there is no open socket. */
  send<T extends ServerToRunner['type']>(
    workstationId: string,
    type: T,
    payload: Omit<Extract<ServerToRunner, { type: T }>, 'v' | 'id' | 'type' | 'ts'>,
    now: Date = new Date(),
  ): boolean {
    const c = this.conns.get(workstationId);
    if (!c || c.socket.readyState !== 1) return false;
    c.socket.send(JSON.stringify(makeEnvelope(type, payload as Record<string, unknown>, now)));
    return true;
  }

  close(workstationId: string, code: number, reason: string): void {
    const c = this.conns.get(workstationId);
    if (!c) return;
    this.conns.delete(workstationId);
    try {
      c.socket.close(code, reason);
    } catch {
      // already closed
    }
  }
}
