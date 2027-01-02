import type { DiskBreakdown, DiskLimitSource, DiskStatusPayload } from '@aom/shared';
import { type Logger, nullLogger } from '../log.ts';
import {
  DISK_BREAKDOWN_MIN_INTERVAL_MS,
  DISK_READ_TIMEOUT_MS,
  DISK_READING_MAX_AGE_MS,
  DISK_START_READ_TIMEOUT_MS,
  DISK_STATUS_REFRESH_MS,
  DISK_STOP_MARGIN_BYTES,
  DISK_WARN_MARGIN_BYTES,
  type DiskLevel,
  type DiskLimits,
  type DiskSpace,
  diskHoldText,
  measureDiskUsage,
  nextDiskLevel,
  readFreeBytes,
} from './disk.ts';

export interface ResolvedDiskLimits extends DiskLimits {
  source: DiskLimitSource;
}

export interface DiskGuardDeps {
  /** The runner root: card folders, agent folders and caches live on its drive. */
  root: string;
  limits(): ResolvedDiskLimits;
  read?(path: string, timeoutMs: number): Promise<DiskSpace>;
  measure?(): Promise<DiskBreakdown>;
  now?(): number;
  log?: Logger;
  /** A status to send (the runner sends `disk.status` only to a server with the feature). */
  onStatus(s: DiskStatusPayload): void;
}

/**
 * Watches the free space on the runner root's drive: a level with hysteresis (`nextDiskLevel`), a hold on new shifts
 * below the stop limit, and a bounded breakdown of what uses the space while the disk is low. A failed reading never
 * holds a shift by itself: the last good reading stands in while it is recent, after that the level is unknown.
 * Nothing is ever deleted.
 */
export class DiskGuard {
  private level: DiskLevel = 'ok';
  private last: { space: DiskSpace; at: number } | null = null;
  private readingError: string | undefined;
  private failing = false;
  private breakdown: DiskBreakdown | undefined;
  private breakdownAt = 0;
  private measuring: Promise<void> | null = null;
  private lastSent: { key: string; at: number } | null = null;
  private readonly log: Logger;

  constructor(private readonly deps: DiskGuardDeps) {
    this.log = deps.log ?? nullLogger;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** The last good reading when it is recent enough to stand in for a failed one. */
  private recent(): DiskSpace | null {
    if (!this.last) return null;
    return this.now() - this.last.at <= DISK_READING_MAX_AGE_MS ? this.last.space : null;
  }

  /** The current level: `unknown` when there is no recent good reading. */
  currentLevel(): DiskLevel | 'unknown' {
    return this.recent() ? this.level : 'unknown';
  }

  /** True while new shifts are held (a recent reading at the stop level). */
  holding(): boolean {
    return this.currentLevel() === 'stop';
  }

  private async read(timeoutMs: number): Promise<boolean> {
    try {
      const space = await (this.deps.read ?? ((p, t) => readFreeBytes(p, { timeoutMs: t })))(
        this.deps.root,
        timeoutMs,
      );
      this.last = { space, at: this.now() };
      this.level = nextDiskLevel(this.level, space.free, this.deps.limits());
      this.readingError = undefined;
      this.failing = false;
      return true;
    } catch (e) {
      const text = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      this.readingError = text;
      if (!this.failing) this.log.warn(`disk: could not read the free space of ${this.deps.root}: ${text}`);
      this.failing = true;
      return false;
    }
  }

  /** Periodic: read, update the level, start a breakdown while low, report on a change (or every few minutes). */
  async tick(): Promise<void> {
    await this.read(DISK_READ_TIMEOUT_MS);
    this.maybeMeasure();
    this.report();
  }

  /** Before a shift starts: a fresh reading. Returns the reason to hold the start, or null (may start). */
  async startHold(): Promise<string | null> {
    const ok = await this.read(DISK_START_READ_TIMEOUT_MS);
    if (!ok && !this.recent()) this.log.warn('disk: no recent free-space reading; the shift starts anyway');
    this.maybeMeasure();
    this.report();
    const space = this.recent();
    if (!space || this.level !== 'stop') return null;
    return diskHoldText(this.deps.root, space.free, this.deps.limits());
  }

  /** The owner changed the limits: re-evaluate the level at once and report. */
  limitsChanged(): void {
    const space = this.recent();
    if (space) this.level = nextDiskLevel(this.level, space.free, this.deps.limits());
    this.maybeMeasure();
    this.report(true);
  }

  /** Sends the status now (after `welcome`). */
  resend(): void {
    this.report(true);
  }

  /** Resolves once a running breakdown has finished (tests). */
  async idle(): Promise<void> {
    await this.measuring;
  }

  private maybeMeasure(): void {
    if (this.currentLevel() === 'ok' || this.currentLevel() === 'unknown') return;
    if (this.measuring) return;
    if (this.breakdown && this.now() - this.breakdownAt < DISK_BREAKDOWN_MIN_INTERVAL_MS) return;
    this.breakdownAt = this.now();
    this.breakdown = { state: 'pending', items: [] };
    const measure = this.deps.measure ?? (() => measureDiskUsage(this.deps.root));
    this.measuring = (async () => {
      try {
        this.breakdown = await measure();
      } catch (e) {
        this.breakdown = {
          state: 'failed',
          items: [],
          note: `measuring failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300),
        };
      } finally {
        this.measuring = null;
      }
      this.report(true);
    })();
  }

  status(): DiskStatusPayload {
    const l = this.deps.limits();
    const space = this.recent();
    const level = this.currentLevel();
    return {
      level,
      hold: level === 'stop',
      path: this.deps.root.slice(0, 1000),
      freeBytes: space ? Math.max(0, Math.round(space.free)) : null,
      totalBytes: space ? Math.max(0, Math.round(space.total)) : null,
      measuredAt: space && this.last ? new Date(this.last.at).toISOString() : null,
      ...(this.readingError ? { readingError: this.readingError } : {}),
      warnBytes: l.warnBytes,
      stopBytes: l.stopBytes,
      warnClearBytes: l.warnBytes + DISK_WARN_MARGIN_BYTES,
      resumeBytes: l.stopBytes + DISK_STOP_MARGIN_BYTES,
      limitSource: l.source,
      ...(level !== 'ok' && level !== 'unknown' && this.breakdown ? { breakdown: this.breakdown } : {}),
    };
  }

  /** Sends the status when what matters changed (level, hold, breakdown state, limits) or it is due for a refresh. */
  private report(force = false): void {
    const s = this.status();
    const key = JSON.stringify([
      s.level,
      s.hold,
      s.warnBytes,
      s.stopBytes,
      s.breakdown?.state,
      s.breakdown?.measuredAt,
    ]);
    const now = this.now();
    if (
      !force &&
      this.lastSent &&
      this.lastSent.key === key &&
      now - this.lastSent.at < DISK_STATUS_REFRESH_MS
    )
      return;
    this.lastSent = { key, at: now };
    try {
      this.deps.onStatus(s);
    } catch (e) {
      this.log.warn(`disk: could not send the status: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
